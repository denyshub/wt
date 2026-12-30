"use strict";

const byId = (id) => document.getElementById(id);
const ui = Object.fromEntries([
  "new-room", "connection", "stage-frame", "empty-player", "play", "seek", "skip-back", "skip-forward",
  "elapsed", "duration", "player-feedback", "player-message", "resume",
  "video-form", "video", "add-video", "video-message", "room-link", "copy", "copy-message",
  "join-room", "join-dialog", "join-form", "join-code", "join-submit", "join-cancel", "join-message",
  "room-code", "copy-code",
].map((id) => [id, byId(id)]));

const roomPath = /^\/r\/([^/]+)\/?$/;
const roomCodePattern = /^[A-Za-z0-9_-]{12}$/;
const videoPattern = /^[A-Za-z0-9_-]{11}$/;
let roomId = null;
let state = null;
let stateAt = 0;
let socket;
let reconnectTimer;
let reconnectDelay = 500;
let connected = false;
let creating = false;
let joinRequest = null;
let pending = false;
let scrubbing = false;

let player;
let apiPromise;
let playerReady = false;
let playerFailed = false;
let loadedVideo = null;
let cuedPosition = null;
let autoplayBlocked = false;
let endedRevision = null;
let startingPlayback = null;

function showMessage(element, message = "") {
  element.textContent = message;
  element.hidden = !message;
}

function showPlayerMessage(message = "", offerResume = false) {
  ui["player-feedback"].hidden = !message;
  ui["player-message"].textContent = message;
  ui.resume.hidden = !offerResume;
}

function setConnection(status, message) {
  connected = status === "online";
  ui.connection.dataset.status = status;
  ui.connection.textContent = message;
  refreshControls();
}

async function request(path, { method = "POST", body, signal } = {}) {
  const response = await fetch(path, {
    method,
    signal,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const descriptions = {
      404: "Кімнату не знайдено. Перевірте код.",
      409: "Стан кімнати змінився. Спробуйте ще раз.",
      422: "Перевірте введені дані.",
      503: "Кімната тимчасово недоступна. Спробуйте ще раз.",
    };
    throw new Error(descriptions[response.status] || "Запит не вдався. Спробуйте ще раз.");
  }
  return response.json();
}

function videoIdFromInput(input) {
  const value = input.trim();
  if (videoPattern.test(value)) return value;

  let url;
  try {
    url = new URL(value.includes("://") ? value : "https://" + value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  const [, kind, id] = url.pathname.split("/");
  let candidate;
  if (["youtu.be", "www.youtu.be"].includes(url.hostname)) {
    candidate = kind;
  } else if (["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"].includes(url.hostname)) {
    if (kind === "watch") candidate = url.searchParams.get("v");
    if (["shorts", "embed", "live"].includes(kind)) candidate = id;
  }
  return candidate && videoPattern.test(candidate) ? candidate : null;
}

function enterRoom(id, historyMode) {
  clearTimeout(reconnectTimer);
  const previousSocket = socket;
  socket = null;
  previousSocket?.close();

  roomId = id;
  state = null;
  scrubbing = false;
  pending = false;
  reconnectDelay = 500;
  loadedVideo = null;
  cuedPosition = null;
  playerFailed = false;
  autoplayBlocked = false;
  endedRevision = null;
  startingPlayback = null;
  if (playerReady) player.stopVideo();

  const path = "/r/" + id;
  if (historyMode) history[historyMode](null, "", path);
  ui["room-link"].value = new URL(path, location.origin);
  ui["room-code"].value = id;
  ui.copy.disabled = false;
  ui["copy-code"].disabled = false;
  ui.video.value = "";
  ui["stage-frame"].hidden = true;
  ui["empty-player"].hidden = false;
  showMessage(ui["copy-message"]);
  showMessage(ui["video-message"]);
  showPlayerMessage();
  setConnection("pending", "Підключення…");
  connect(id);
}

async function createRoom(historyMode) {
  if (creating) return;
  const previousRoomId = roomId;
  creating = true;
  ui["new-room"].disabled = true;
  if (!roomId) setConnection("pending", "Створення кімнати…");
  try {
    const room = await request("/api/rooms");
    if (roomId === previousRoomId) enterRoom(room.room_id, historyMode);
  } catch (error) {
    if (!roomId) setConnection("offline", "Кімната недоступна");
    showMessage(ui["video-message"], error.message);
  } finally {
    creating = false;
    ui["new-room"].disabled = false;
  }
}

function connect(id) {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  const connection = new WebSocket(scheme + "//" + location.host + "/ws/rooms/" + id);
  socket = connection;

  connection.onmessage = ({ data }) => {
    if (connection !== socket) return;
    reconnectDelay = 500;
    acceptState(JSON.parse(data), !connected);
    setConnection("online", "На зв’язку");
  };

  connection.onclose = ({ code }) => {
    if (connection !== socket) return;
    if (code === 4404) {
      setConnection("offline", "Кімнату не знайдено");
      ui.copy.disabled = true;
      ui["copy-code"].disabled = true;
      return;
    }
    setConnection("pending", "Відновлення зв’язку…");
    reconnectTimer = setTimeout(() => connect(id), reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 8000);
  };
}

function acceptState(next, reconnect = false) {
  if (next.room_id !== roomId || (state && next.revision < state.revision)) return;
  if (!reconnect && next.revision === state?.revision) return;
  const previous = state;
  state = next;
  stateAt = performance.now();
  if (previous?.video_revision !== next.video_revision) {
    loadedVideo = null;
    playerFailed = false;
    autoplayBlocked = false;
    showPlayerMessage();
  }
  if (next.video_id) {
    ui["empty-player"].hidden = true;
    ui["stage-frame"].hidden = false;
    preparePlayer();
    syncPlayer(true);
  }
  refreshControls();
}

async function control(action, body, feedback = showPlayerMessage) {
  const id = roomId;
  if (pending || !connected) return;
  pending = true;
  refreshControls();
  try {
    const next = await request("/api/rooms/" + id + "/" + action, { body });
    if (roomId === id) acceptState(next);
  } catch (error) {
    if (roomId === id) {
      syncPlayer(true);
      feedback(error.message);
    }
  } finally {
    if (roomId === id) {
      pending = false;
      refreshControls();
    }
  }
}

function loadYouTube() {
  if (!apiPromise) {
    apiPromise = new Promise((resolve, reject) => {
      window.onYouTubeIframeAPIReady = resolve;
      const script = document.createElement("script");
      script.src = "https://www.youtube.com/iframe_api";
      script.onerror = () => {
        script.remove();
        reject(new Error("YouTube недоступний. Оновіть сторінку або спробуйте інше відео."));
      };
      document.head.append(script);
    }).catch((error) => {
      apiPromise = null;
      throw error;
    });
  }
  return apiPromise;
}

async function preparePlayer() {
  if (player) return;
  try {
    await loadYouTube();
    if (player || !state?.video_id) return;
    player = new window.YT.Player("player", {
      width: "100%",
      height: "100%",
      playerVars: { controls: 1, playsinline: 1, origin: location.origin },
      events: {
        onReady: () => {
          playerReady = true;
          syncPlayer(true);
          refreshControls();
        },
        onStateChange: onPlayerStateChange,
        onAutoplayBlocked: () => {
          if (!state?.playing) return;
          autoplayBlocked = true;
          showPlayerMessage("Браузер очікує вашого дозволу на відтворення.", true);
        },
        onError: () => {
          playerFailed = true;
          showPlayerMessage("YouTube не зміг відтворити це відео в кімнаті. Додайте інше відео.");
          refreshControls();
        },
      },
    });
  } catch (error) {
    showPlayerMessage(error.message);
  }
}

function duration() {
  return playerReady && loadedVideo === state?.video_id ? player.getDuration() || 0 : 0;
}

function targetPosition() {
  if (!state) return 0;
  const progress = state.playing
    ? Math.max(0, state.server_time - state.updated_at + (performance.now() - stateAt) / 1000)
    : 0;
  return Math.min(state.position + progress, duration() || Infinity);
}

function syncPlayer(force = false) {
  if (!playerReady || !state?.video_id || playerFailed) return;
  const seconds = targetPosition();
  if (loadedVideo !== state.video_id) {
    loadedVideo = state.video_id;
    cuedPosition = state.playing ? null : seconds;
    const video = { videoId: loadedVideo, startSeconds: seconds };
    if (state.playing) player.loadVideoById(video);
    else player.cueVideoById(video);
    return;
  }

  if (!state.playing && startingPlayback?.revision === state.revision) return;
  const mode = player.getPlayerState();
  const yt = window.YT.PlayerState;
  if (!state.playing && autoplayBlocked) {
    autoplayBlocked = false;
    showPlayerMessage();
  }
  if (state.playing && (autoplayBlocked || (!force && mode === yt.BUFFERING))) return;
  if (!force && !state.playing && [yt.UNSTARTED, yt.CUED, yt.BUFFERING].includes(mode)) return;

  if (!state.playing && (mode === yt.PLAYING || mode === yt.BUFFERING)) player.pauseVideo();
  // The iframe can still report time zero when a video is cued at a later position.
  const current = mode === yt.CUED || mode === yt.UNSTARTED
    ? cuedPosition ?? player.getCurrentTime()
    : player.getCurrentTime();
  if (Math.abs(current - seconds) > (force ? 0.25 : 1.5)) {
    if (!state.playing && mode !== yt.PAUSED) {
      cuedPosition = seconds;
      player.cueVideoById({ videoId: loadedVideo, startSeconds: seconds });
    } else {
      player.seekTo(seconds, true);
    }
  }
  if (state.playing && mode !== yt.PLAYING && mode !== yt.BUFFERING
      && (mode !== yt.ENDED || seconds < duration() - 0.5)) {
    player.playVideo();
  }
}

function onPlayerStateChange({ data }) {
  const yt = window.YT.PlayerState;
  if (data === yt.PLAYING) {
    if (autoplayBlocked) showPlayerMessage();
    autoplayBlocked = false;
    if (playerReady && !playerFailed && state?.video_id && loadedVideo === state.video_id
        && player.getPlayerState() === yt.PLAYING) {
      cuedPosition = null;
      startPlayback(true);
    }
  }
  if (data === yt.ENDED) finishVideo();
  refreshControls();
}

async function startPlayback(alreadyPlaying = false) {
  if (!state?.video_id || state.playing || startingPlayback || pending || !connected) return;
  const start = { revision: state.revision };
  const end = duration();
  const restart = end > 0 && targetPosition() >= end - 0.25;
  startingPlayback = start;
  try {
    if (!alreadyPlaying) {
      if (restart) player.seekTo(0, true);
      // Start inside the click so mobile browsers can grant playback permission.
      player.playVideo();
    }
    await control("play", restart ? { restart: true } : undefined);
  } finally {
    if (startingPlayback === start) {
      startingPlayback = null;
      syncPlayer(true);
    }
  }
}

function finishVideo() {
  if (!state?.playing || endedRevision === state.revision || !connected || pending) return;
  const end = duration();
  if (!end || targetPosition() < end - 1) return;
  endedRevision = state.revision;
  control("pause", { position: end, revision: state.revision });
}

function formatTime(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  const tail = String(total % 60).padStart(2, "0");
  if (minutes < 60) return minutes + ":" + tail;
  return Math.floor(minutes / 60) + ":" + String(minutes % 60).padStart(2, "0") + ":" + tail;
}

function renderProgress(position, end) {
  const percentage = end ? Math.min(position / end, 1) * 100 : 0;
  ui.seek.style.setProperty("--position", percentage + "%");
  ui.elapsed.textContent = formatTime(position);
}

function refreshControls() {
  const playing = Boolean(state?.playing);
  const end = duration();
  const available = connected && !pending;
  const canSkip = available && Boolean(state?.video_id) && !playerFailed;
  ui["add-video"].disabled = !available;
  ui.play.disabled = !available || !playerReady || !state?.video_id || playerFailed;
  ui.play.setAttribute("aria-label", playing ? "Призупинити для всіх" : "Відтворити для всіх");
  ui.play.querySelector(".triangle").hidden = playing;
  ui.play.querySelector(".pause-icon").hidden = !playing;
  ui.seek.disabled = ui.play.disabled || !end;
  ui["skip-back"].disabled = !canSkip;
  ui["skip-forward"].disabled = !canSkip;
  ui.duration.textContent = formatTime(end);
  if (!scrubbing) {
    const position = targetPosition();
    ui.seek.max = end || 1;
    ui.seek.value = end ? position : 0;
    renderProgress(position, end);
  }
}

ui["new-room"].addEventListener("click", () => createRoom("pushState"));
ui["join-room"].addEventListener("click", () => {
  ui["join-code"].value = "";
  showMessage(ui["join-message"]);
  ui["join-dialog"].showModal();
});
ui["join-cancel"].addEventListener("click", () => ui["join-dialog"].close());
ui["join-dialog"].addEventListener("close", () => {
  joinRequest?.abort();
  joinRequest = null;
  ui["join-submit"].disabled = false;
});
ui["join-form"].addEventListener("submit", async (event) => {
  event.preventDefault();
  if (joinRequest) return;
  const code = ui["join-code"].value.trim();
  if (!roomCodePattern.test(code)) {
    showMessage(ui["join-message"], "Введіть код із 12 символів, як у запрошенні.");
    ui["join-code"].focus();
    return;
  }

  const attempt = new AbortController();
  const { signal } = attempt;
  joinRequest = attempt;
  ui["join-submit"].disabled = true;
  showMessage(ui["join-message"]);
  try {
    const room = await request("/api/rooms/" + code, { method: "GET", signal });
    if (!ui["join-dialog"].open || signal.aborted) return;
    if (room.room_id !== roomId) enterRoom(room.room_id, "pushState");
    ui["join-dialog"].close();
  } catch (error) {
    if (!signal.aborted) showMessage(ui["join-message"], error.message);
  } finally {
    if (joinRequest === attempt) {
      joinRequest = null;
      ui["join-submit"].disabled = false;
    }
  }
});

ui["video-form"].addEventListener("submit", async (event) => {
  event.preventDefault();
  const id = videoIdFromInput(ui.video.value);
  if (!id) {
    showMessage(ui["video-message"], "Вставте посилання на відео з YouTube або його ID.");
    return;
  }
  showMessage(ui["video-message"]);
  await control("video", { video_id: id }, (message) => showMessage(ui["video-message"], message));
});
async function copyInvite(field, message) {
  try {
    await navigator.clipboard.writeText(field.value);
    showMessage(ui["copy-message"], message);
  } catch {
    field.focus();
    field.select();
    showMessage(ui["copy-message"], "Текст виділено. Скопіюйте його з поля.");
  }
}
ui.copy.addEventListener("click", () => copyInvite(ui["room-link"], "Посилання скопійовано."));
ui["copy-code"].addEventListener("click", () => copyInvite(ui["room-code"], "Код скопійовано."));

ui.play.addEventListener("click", async () => {
  if (!state || pending) return;
  if (state.playing) {
    await control("pause");
  } else {
    await startPlayback();
  }
});
ui.resume.addEventListener("click", () => {
  if (!state?.playing || !playerReady) return;
  autoplayBlocked = false;
  player.seekTo(targetPosition(), true);
  player.playVideo();
});

for (const [id, offset] of [["skip-back", -10], ["skip-forward", 10]]) {
  const button = ui[id];
  let lastPointerClick = -Infinity;
  button.addEventListener("click", (event) => {
    if (button.disabled) return;
    if (event.detail > 0) {
      // A double tap or click counts as one jump even if the first request finished already.
      if (event.timeStamp - lastPointerClick < 350) return;
      lastPointerClick = event.timeStamp;
    }
    const position = Math.max(0, Math.min(duration() || Infinity, targetPosition() + offset));
    control("seek", { position });
  });
}

ui.seek.addEventListener("input", () => {
  scrubbing = true;
  renderProgress(Number(ui.seek.value), Number(ui.seek.max));
});
ui.seek.addEventListener("change", () => {
  const position = Number(ui.seek.value);
  scrubbing = false;
  control("seek", { position });
});
ui.seek.addEventListener("pointercancel", () => {
  scrubbing = false;
  refreshControls();
});

window.addEventListener("popstate", openLocation);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) syncPlayer(true);
});
setInterval(refreshControls, 250);
setInterval(() => {
  if (playerReady && player.getPlayerState() === window.YT.PlayerState.ENDED) finishVideo();
  syncPlayer();
}, 2500);

function openLocation() {
  const match = location.pathname.match(roomPath);
  if (match && roomCodePattern.test(match[1])) {
    enterRoom(match[1]);
  } else if (location.pathname === "/") {
    createRoom("replaceState");
  } else {
    setConnection("offline", "Посилання на кімнату недійсне");
  }
}
openLocation();
