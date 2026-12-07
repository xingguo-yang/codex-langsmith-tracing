// Only present data already loaded by the current LangSmith detail view.
(() => {
  const views = new Map();
  function selectedPayload(element, runId) {
    // React reuses DOM nodes across runs. Prefer the committed fiber and require
    // the run ID from the URL before displaying a request on either panel.
    const key = Object.keys(element).find(k => k.startsWith("__reactFiber$"));
    for (let fiber = element[key]; fiber; fiber = fiber.return) {
      for (const branch of [fiber, fiber.alternate]) {
        const props = branch?.memoizedProps;
        if (!props || typeof props !== "object") continue;
        for (const run of [props, ...Object.values(props)]) {
          if (run?.id === runId && run?.inputs?.codex_native?.format === "openai.responses") {
            return run.inputs.codex_native;
          }
        }
      }
    }
  }

  function panelFor(button) {
    const header = button.closest('[data-state="open"][aria-controls]');
    if (!header) return;
    const panel = document.getElementById(header.getAttribute("aria-controls"));
    const label = header.firstElementChild?.textContent.trim().toLowerCase();
    if (panel && (label === "input" || label === "output")) return {panel, label};
  }

  function jsonNode(value, prefix = "", suffix = "", root = false) {
    const container = value !== null && typeof value === "object";
    const keys = container ? Object.keys(value) : [];
    if (!keys.length) {
      const row = document.createElement("div");
      row.textContent = prefix + JSON.stringify(value) + suffix;
      return row;
    }

    const array = Array.isArray(value);
    const left = array ? "[" : "{";
    const right = array ? "]" : "}";
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.append(prefix + left);
    const preview = document.createElement("span");
    preview.className = "codex-fold-preview";
    preview.textContent = "…" + right + suffix;
    summary.append(preview);
    details.append(summary);

    function populate() {
      if (!details.open || details.children.length > 1) return;
      const children = document.createElement("div");
      children.className = "codex-json-children";
      for (const [index, key] of keys.entries()) {
        const label = array ? "" : JSON.stringify(key) + ": ";
        children.append(jsonNode(value[key], label, index + 1 < keys.length ? "," : ""));
      }
      const close = document.createElement("div");
      close.textContent = right + suffix;
      details.append(children, close);
    }

    details.addEventListener("toggle", populate);
    details.open = root;
    populate();
    return details;
  }

  let group;
  const collapsedThreads = new Set();

  function updateThreadGroup() {
    const thread = new URL(location.href).searchParams.get("peekedConversationId");
    const tree = thread && document.querySelector('[role="tree"][aria-label="Trace run tree"]');
    if (group && (tree !== group.tree || thread !== group.thread)) {
      group.tree.classList.remove("codex-thread-tree", "codex-thread-collapsed");
      group.button.remove();
      group = undefined;
    }
    if (!tree) return;
    if (group) {
      if (tree.previousElementSibling !== group.button) tree.before(group.button);
      return;
    }
    // The thread detail pane already scopes this native tree to the selected
    // conversation. Leave its rows in place so virtualization and selection work.
    const rows = tree.querySelectorAll('[id^="run-tree-node-"]');
    if (![...rows].some(row => /\bopenai\.codex\b/.test(row.textContent))) return;
    const button = document.createElement("button");
    button.className = "codex-thread-heading";
    button.type = "button";
    button.textContent = "会话 · " + thread.slice(-8);
    button.title = thread;
    function setExpanded(expanded) {
      button.setAttribute("aria-expanded", String(expanded));
      tree.classList.toggle("codex-thread-collapsed", !expanded);
    }
    button.onclick = () => {
      const expanded = collapsedThreads.has(thread);
      if (expanded) collapsedThreads.delete(thread);
      else collapsedThreads.add(thread);
      setExpanded(expanded);
    };
    tree.classList.add("codex-thread-tree");
    setExpanded(!collapsedThreads.has(thread));
    tree.before(button);
    group = { tree, button, thread };
  }

  function update() {
    updateThreadGroup();
    const seen = new Set();
    const runId = new URL(location.href).searchParams.get("run_id");
    if (runId) for (const button of document.querySelectorAll('button[aria-haspopup]')) {
      const mode = button.textContent.trim().toLowerCase();
      if (!["json", "plain", "plain text"].includes(mode)) continue;
      const section = panelFor(button);
      if (!section) continue;
      const {panel, label} = section;
      const capture = selectedPayload(button, runId);
      const payload = label === "input" ? capture?.request : capture?.response;
      if (!payload) continue;
      seen.add(panel);
      const prior = views.get(panel);
      if (prior?.payload === payload && prior.mode === mode && prior.view.parentNode === panel) continue;
      prior?.view.remove();
      const view = document.createElement("div");
      view.className = "codex-native-view";
      const json = mode === "json";
      const code = document.createElement(json ? "div" : "pre");
      if (json) {
        code.className = "codex-json-tree";
        code.append(jsonNode(payload, "", "", true));
      } else {
        code.textContent = JSON.stringify(payload);
      }
      const copy = document.createElement("button");
      copy.type = "button";
      copy.textContent = "Copy raw";
      copy.onclick = async () => {
        const raw = JSON.stringify(payload, null, json ? 2 : undefined);
        try {
          await navigator.clipboard.writeText(raw);
          copy.textContent = "Copied";
        } catch {
          let field = view.querySelector("textarea");
          if (!field) {
            field = document.createElement("textarea");
            field.readOnly = true;
            field.setAttribute("aria-label", "Raw JSON");
            view.append(field);
          }
          field.value = raw;
          field.focus();
          field.select();
        }
      };
      view.append(code, copy);
      panel.append(view);
      panel.setAttribute("data-codex-native-active", "");
      views.set(panel, {view, payload, mode});
    }
    for (const [panel, {view}] of views) if (!seen.has(panel)) {
      panel.removeAttribute("data-codex-native-active");
      view.remove();
      views.delete(panel);
    }
  }
  let pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; update(); });
  }
  new MutationObserver(schedule).observe(document.body, {
    childList: true, subtree: true, characterData: true,
    attributes: true, attributeFilter: ["data-state", "aria-expanded"]
  });
  addEventListener("popstate", schedule);
  schedule();
})();
