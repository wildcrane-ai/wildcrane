"use strict";

(() => {
  const FPS = 10;
  const ACTION = "sprite-action";
  const SPEED = "sprite-speed";
  const PLAY = "sprite-play";
  const MORE_ACTIONS = "sprite-more-actions";
  const ACTION_LIMIT = 20;
  const speedOptions = [0.25, 0.5, 1, 2].map(speed => ({ value: String(speed), label: `${speed}×` }));
  const copyByLocale = {
    zh: {
      action: "动作", moreActions: "更多动作", speed: "播放速度", play: "播放", pause: "暂停",
      title: "精灵图预览", frame: "精灵图帧", loading: "正在加载精灵图…",
      error: "无法加载精灵图预览。", allFrames: "全部帧",
      frameControls: "逐帧控制", previousFrame: "上一帧", nextFrame: "下一帧",
    },
    en: {
      action: "Action", moreActions: "More actions", speed: "Playback speed", play: "Play", pause: "Pause",
      title: "Sprite preview", frame: "Sprite frame", loading: "Loading spritesheet…",
      error: "Could not load spritesheet preview.", allFrames: "All frames",
      frameControls: "Frame controls", previousFrame: "Previous frame", nextFrame: "Next frame",
    },
  };

  const preview = window.wildcranePreview;
  const data = window.spritePreview;
  const stage = document.getElementById("stage");
  const surface = stage.querySelector(".surface");
  const canvas = document.getElementById("sprite");
  const ctx = canvas.getContext("2d");
  const statusEl = document.getElementById("status");
  const frameControls = document.getElementById("frame-controls");
  const previous = document.getElementById("previous-frame");
  const next = document.getElementById("next-frame");
  const frameCount = document.getElementById("frame-count");
  const atlas = new Image();

  let copy;
  let status = "loading";
  let active;
  let shareAction = false;
  let actionPage = 0;
  let frameAt = 0;
  let playing = !matchMedia("(prefers-reduced-motion: reduce)").matches;
  let speed = "1";
  let raf = 0;
  let last = 0;
  let spent = 0;

  function localize(locale) {
    copy = copyByLocale[locale === "zh" ? "zh" : "en"];
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
    document.title = copy.title;
    canvas.setAttribute("aria-label", copy.frame);
    frameControls.setAttribute("aria-label", copy.frameControls);
    previous.setAttribute("aria-label", copy.previousFrame);
    next.setAttribute("aria-label", copy.nextFrame);
    showStatus();
  }

  function showStatus() {
    statusEl.hidden = !status;
    statusEl.textContent = status ? copy[status] : "";
  }

  localize(preview?.context.locale ?? (/^zh\b/i.test(navigator.language) ? "zh" : "en"));
  if (!data?.actions?.length || !ctx) {
    status = "error";
    preview?.onContext(({ locale }) => localize(locale));
    showStatus();
    return;
  }

  function cellOf(frames) {
    let w = 1;
    let h = 1;
    for (const frame of frames) {
      w = Math.max(w, frame.sourceW);
      h = Math.max(h, frame.sourceH);
    }
    return { w, h };
  }

  const actions = data.actions.map((action, index) => ({
    ...action, index, cell: cellOf(action.frames.map(frame => data.frames[frame])),
  }));
  const actionsById = new Map(actions.map(action => [action.id, action]));
  const packCell = cellOf(data.frames);
  const padding = 2 * parseFloat(getComputedStyle(stage).paddingLeft);
  active = actions[0];

  function draw() {
    const { w, h } = active.cell;
    const frame = data.frames[active.frames[frameAt]];
    const roomW = Math.max(1, surface.clientWidth);
    const roomH = Math.max(1, surface.clientHeight);
    const fit = Math.min(roomW / w, roomH / h);
    const scale = fit >= 1 ? Math.floor(fit) : fit;
    const pixelScale = scale * (window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(w * pixelScale));
    canvas.height = Math.max(1, Math.round(h * pixelScale));
    canvas.style.width = `${w * scale}px`;
    canvas.style.height = `${h * scale}px`;

    ctx.setTransform(pixelScale, 0, 0, pixelScale, 0, 0);
    ctx.imageSmoothingEnabled = false;
    const x = Math.floor((w - frame.sourceW) / 2) + frame.dx;
    const y = Math.floor((h - frame.sourceH) / 2) + frame.dy;
    if (frame.rotated) {
      ctx.translate(x, y + frame.packedW);
      ctx.rotate(-Math.PI / 2);
    }
    ctx.drawImage(atlas, frame.x, frame.y, frame.packedW, frame.packedH,
      frame.rotated ? 0 : x, frame.rotated ? 0 : y, frame.packedW, frame.packedH);
    const count = active.frames.length;
    frameCount.textContent = `${frameAt + 1} / ${count}`;
    previous.disabled = next.disabled = count < 2;
  }

  function tick(now) {
    if (last) spent += (now - last) * Number(speed);
    last = now;
    const stepMs = 1000 / FPS;
    const steps = Math.floor(spent / stepMs);
    if (steps) {
      spent -= steps * stepMs;
      frameAt = (frameAt + steps) % active.frames.length;
      draw();
    }
    raf = requestAnimationFrame(tick);
  }

  function syncLoop() {
    cancelAnimationFrame(raf);
    last = 0;
    spent = 0;
    if (!status && playing && !document.hidden && active.frames.length > 1) {
      raf = requestAnimationFrame(tick);
    }
  }

  function selectPlayback(actionId, rate) {
    let redraw = false;
    const action = actionsById.get(actionId);
    if (action && action !== active) {
      active = action;
      actionPage = Math.floor(action.index / (ACTION_LIMIT - 1));
      frameAt = 0;
      redraw = true;
    }
    const speedChanged = speed !== rate && speedOptions.some(option => option.value === rate);
    if (speedChanged) speed = rate;
    if (!status && redraw) draw();
    if (redraw || speedChanged) syncLoop();
  }

  function actionOption({ id, name }) {
    const label = name.trim() || copy.allFrames;
    return { value: id, label: label.length > 80 ? `${label.slice(0, 79).replace(/\p{Surrogate}$/u, "")}…` : label };
  }

  function publishControls() {
    if (!preview || status) return;
    const controls = [];
    if (actions.length > 1) {
      let visible = actions;
      if (actions.length > ACTION_LIMIT) {
        // Reserve a slot for the active action when showing another page.
        const pageSize = ACTION_LIMIT - 1;
        const start = actionPage * pageSize;
        visible = actions.slice(start, start + pageSize);
        if (!visible.includes(active)) visible.unshift(active);
      }
      controls.push({ id: ACTION, type: "dropdown", label: copy.action, shared: shareAction,
        value: active.id, options: visible.map(actionOption) });
      if (actions.length > ACTION_LIMIT) {
        controls.push({ id: MORE_ACTIONS, type: "button", label: copy.moreActions });
      }
    }
    controls.push(
      { id: SPEED, type: "dropdown", label: copy.speed, shared: true, value: speed, options: speedOptions },
      { id: PLAY, type: "button", label: playing ? copy.pause : copy.play, icon: playing ? "pause" : "play",
        pressed: playing, disabled: active.frames.length < 2 },
    );
    preview.setControls(controls);
  }

  function onControl(id, value) {
    switch (id) {
      case ACTION: selectPlayback(value, speed); break;
      case SPEED: selectPlayback(active.id, value); break;
      case PLAY:
        if (typeof value === "boolean" && active.frames.length > 1) {
          playing = value;
          syncLoop();
        }
        break;
      case MORE_ACTIONS:
        actionPage = (actionPage + 1) % Math.ceil(actions.length / (ACTION_LIMIT - 1));
        break;
    }
    publishControls();
  }

  function setupStandaloneControls() {
    const actionSelect = document.getElementById("action");
    const speedSelect = document.getElementById("speed");
    const playButton = document.getElementById("play");
    const fill = (select, label, options) => {
      select.setAttribute("aria-label", label);
      select.replaceChildren(...options.map(({ label, value }) => new Option(label, value)));
    };
    fill(actionSelect, copy.action, actions.map(actionOption));
    fill(speedSelect, copy.speed, speedOptions);
    actionSelect.hidden = actions.length < 2;
    document.getElementById("standalone-controls").hidden = false;

    const update = () => {
      actionSelect.value = active.id;
      speedSelect.value = speed;
      playButton.textContent = playing ? copy.pause : copy.play;
      playButton.disabled = active.frames.length < 2;
    };
    actionSelect.addEventListener("change", () => { selectPlayback(actionSelect.value, speed); update(); });
    speedSelect.addEventListener("change", () => selectPlayback(active.id, speedSelect.value));
    playButton.addEventListener("click", () => { playing = !playing; syncLoop(); update(); });
    return update;
  }

  if (preview) {
    const syncContext = ({ locale, mode, sharedState }) => {
      localize(locale);
      if (mode !== "fullscreen") shareAction = mode === "set";
      selectPlayback(shareAction ? sharedState[ACTION] : undefined, sharedState[SPEED]);
      publishControls();
    };
    preview.onControl(onControl);
    preview.onContext(syncContext);
    syncContext(preview.context);
  }

  function fail() {
    status = "error";
    showStatus();
  }

  atlas.addEventListener("error", fail, { once: true });
  atlas.addEventListener("load", () => {
    if (atlas.naturalWidth !== data.size[0] || atlas.naturalHeight !== data.size[1]) {
      fail();
      return;
    }
    status = "";
    showStatus();
    canvas.hidden = false;
    frameControls.hidden = false;
    const updateControls = !preview && window === window.top ? setupStandaloneControls() : publishControls;
    updateControls();

    let reportedHeight;
    const layout = () => {
      const width = stage.clientWidth;
      const chromeHeight = padding + frameControls.offsetHeight + parseFloat(getComputedStyle(frameControls).marginTop);
      const height = Math.round(Math.max(160, Math.min(480, (width - padding) * packCell.h / packCell.w + chromeHeight)));
      if (preview && preview.context.mode !== "fullscreen" && width && height !== reportedHeight) {
        reportedHeight = height;
        preview.resize(height);
      }
      draw();
    };
    layout();
    new ResizeObserver(layout).observe(stage);
    document.addEventListener("visibilitychange", syncLoop);

    const step = (direction) => {
      playing = false;
      const count = active.frames.length;
      frameAt = (frameAt + direction + count) % count;
      syncLoop();
      draw();
      updateControls();
    };
    previous.addEventListener("click", () => step(-1));
    next.addEventListener("click", () => step(1));
    canvas.addEventListener("keydown", event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || active.frames.length < 2) return;
      if (event.code === "Space") {
        if (!event.repeat) playing = !playing;
        syncLoop();
        updateControls();
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        step(event.key === "ArrowLeft" ? -1 : 1);
      } else {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    });
    syncLoop();
  }, { once: true });
  atlas.src = data.atlas;
})();
