import asyncio
import os
import secrets
import time
from collections.abc import AsyncIterator, Callable
from contextlib import aclosing, asynccontextmanager
from pathlib import Path
from typing import Annotated

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from redis.asyncio import Redis
from redis.exceptions import RedisError, WatchError

STATIC = Path(__file__).with_name("static")


class RoomState(BaseModel):
    room_id: str
    video_id: str | None = None
    playing: bool = False
    position: float = 0
    updated_at: float
    revision: int = 0
    video_revision: int = 0

    def position_at(self, now: float) -> float:
        return self.position + (max(0, now - self.updated_at) if self.playing else 0)

    def snapshot(self) -> "Snapshot":
        now = time.time()
        return Snapshot(**self.model_dump(), server_time=now)


class Snapshot(RoomState):
    server_time: float


class VideoRequest(BaseModel):
    video_id: Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{11}$")]


class SeekRequest(BaseModel):
    position: Annotated[float, Field(ge=0, allow_inf_nan=False)]


class PlayRequest(BaseModel):
    restart: bool = False


class PauseRequest(BaseModel):
    position: Annotated[float, Field(ge=0, allow_inf_nan=False)] | None = None
    revision: Annotated[int, Field(ge=0)] | None = None


class Rooms:
    def __init__(self, redis: Redis):
        self.redis = redis

    @staticmethod
    def key(room_id: str) -> str:
        return f"watchroom:state:{room_id}"

    @staticmethod
    def channel(room_id: str) -> str:
        return f"watchroom:events:{room_id}"

    async def create(self) -> RoomState:
        while True:
            room = RoomState(room_id=secrets.token_urlsafe(9), updated_at=time.time())
            if await self.redis.set(self.key(room.room_id), room.model_dump_json(), nx=True):
                return room

    async def get(self, room_id: str) -> RoomState | None:
        raw = await self.redis.get(self.key(room_id))
        return RoomState.model_validate_json(raw) if raw else None

    async def update(
        self, room_id: str, change: Callable[[RoomState, float], dict | None]
    ) -> RoomState:
        key = self.key(room_id)
        for _ in range(16):
            async with self.redis.pipeline() as transaction:
                try:
                    await transaction.watch(key)
                    raw = await transaction.get(key)
                    if raw is None:
                        raise HTTPException(404, "Room not found")
                    room = RoomState.model_validate_json(raw)
                    now = time.time()
                    fields = change(room, now)
                    if fields is None:
                        return room
                    updated = room.model_copy(
                        update={**fields, "updated_at": now, "revision": room.revision + 1}
                    )
                    payload = updated.model_dump_json()
                    transaction.multi()
                    transaction.set(key, payload)
                    transaction.publish(self.channel(room_id), payload)
                    await transaction.execute()
                    return updated
                except WatchError:
                    continue
        raise HTTPException(409, "Concurrent updates, try again")

    async def subscribe(self, room_id: str) -> AsyncIterator[RoomState | None]:
        async with self.redis.pubsub() as subscription:
            await subscription.subscribe(self.channel(room_id))
            async for event in subscription.listen():
                if event["type"] == "subscribe":
                    # Read after Redis confirms the subscription so no update can slip by.
                    yield await self.get(room_id)
                elif event["type"] == "message":
                    yield RoomState.model_validate_json(event["data"])


@asynccontextmanager
async def lifespan(application: FastAPI):
    async with Redis.from_url(
        os.getenv("REDIS_URL", "redis://127.0.0.1:6379/0"),
        decode_responses=True,
        socket_connect_timeout=3,
    ) as redis:
        application.state.rooms = Rooms(redis)
        yield


app = FastAPI(title="Кіноколо", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.exception_handler(RedisError)
async def redis_unavailable(_request: Request, _error: RedisError):
    return JSONResponse({"detail": "Room storage is unavailable"}, status_code=503)


@app.get("/", include_in_schema=False)
@app.get("/r/{room_id}", include_in_schema=False)
async def index():
    return FileResponse(STATIC / "index.html")


@app.post("/api/rooms", response_model=Snapshot, status_code=201)
async def create_room(request: Request):
    room = await request.app.state.rooms.create()
    return room.snapshot()


@app.get("/api/rooms/{room_id}", response_model=Snapshot)
async def get_room(request: Request, room_id: str):
    room = await request.app.state.rooms.get(room_id)
    if room is None:
        raise HTTPException(404, "Room not found")
    return room.snapshot()


@app.post("/api/rooms/{room_id}/video", response_model=Snapshot)
async def set_video(request: Request, room_id: str, body: VideoRequest):
    room = await request.app.state.rooms.update(
        room_id,
        lambda room, _now: {
            "video_id": body.video_id,
            "position": 0.0,
            "playing": False,
            "video_revision": room.video_revision + 1,
        },
    )
    return room.snapshot()


def require_video(room: RoomState) -> None:
    if room.video_id is None:
        raise HTTPException(409, "Room has no video")


@app.post("/api/rooms/{room_id}/play", response_model=Snapshot)
async def play(request: Request, room_id: str, body: PlayRequest | None = None):
    def change(room: RoomState, _now: float):
        require_video(room)
        if body and body.restart:
            return {"playing": True, "position": 0.0}
        if not room.playing:
            return {"playing": True}

    room = await request.app.state.rooms.update(room_id, change)
    return room.snapshot()


@app.post("/api/rooms/{room_id}/pause", response_model=Snapshot)
async def pause(request: Request, room_id: str, body: PauseRequest | None = None):
    def change(room: RoomState, now: float):
        require_video(room)
        if not room.playing or (body and body.revision is not None and body.revision != room.revision):
            return None
        position = body.position if body and body.position is not None else room.position_at(now)
        return {"playing": False, "position": position}

    room = await request.app.state.rooms.update(room_id, change)
    return room.snapshot()


@app.post("/api/rooms/{room_id}/seek", response_model=Snapshot)
async def seek(request: Request, room_id: str, body: SeekRequest):
    def change(room: RoomState, _now: float):
        require_video(room)
        return {"position": body.position}

    room = await request.app.state.rooms.update(room_id, change)
    return room.snapshot()


@app.websocket("/ws/rooms/{room_id}")
async def room_socket(websocket: WebSocket, room_id: str):
    await websocket.accept()

    async def send_updates():
        revision = -1
        async with aclosing(websocket.app.state.rooms.subscribe(room_id)) as updates:
            async for room in updates:
                if room is None:
                    await websocket.close(code=4404, reason="Room not found")
                    return
                if room.revision > revision:
                    await websocket.send_json(room.snapshot().model_dump())
                    revision = room.revision

    async def wait_for_disconnect():
        while (await websocket.receive())["type"] != "websocket.disconnect":
            pass

    tasks = [asyncio.create_task(send_updates()), asyncio.create_task(wait_for_disconnect())]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    except (WebSocketDisconnect, OSError):
        pass
    except RedisError:
        await websocket.close(code=1013, reason="Room storage is unavailable")
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
