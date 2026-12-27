import { h, icon, btn, rpc, invoke, toast } from './core.js';

const POLL_INTERVAL = 3000;
const LETTERS = [...'DEFGHIJKLMNOPQRSTUVWXYZ'];
const VALID_STATUSES = new Set([
  'disabled',
  'missing',
  'connecting',
  'busy',
  'denied',
  'offline',
  'mounted'
]);

const STATUS_COPY = {
  disabled: {
    label: '已关闭',
    tone: '',
    text: '未挂载'
  },
  missing: {
    label: '未安装 WinFsp',
    tone: 'warn',
    text: '挂载设备盘前需要安装 WinFsp。'
  },
  connecting: {
    label: '连接中',
    tone: '',
    text: '正在连接设备并准备挂载。'
  },
  busy: {
    label: '准备中',
    tone: '',
    text: '正在准备设备盘，请稍候。'
  },
  denied: {
    label: '未授权',
    tone: 'warn',
    text: '当前客户端尚未获得浏览授权。'
  },
  offline: {
    label: '设备离线',
    tone: 'warn',
    text: '设备暂不可用，可尝试重新连接。'
  },
  mounted: {
    label: '已挂载',
    tone: 'good',
    text: '只读浏览'
  }
};

function cleanLetter(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim().replace(/:$/, '').toUpperCase();
  return /^[A-Z]$/.test(text) ? text : '';
}

function normalizeExplorer(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const enabled = Boolean(source.Enabled);
  const paired = Boolean(source.Paired);
  const installed = Boolean(source.Installed);

  let status =
    typeof source.Status === 'string'
      ? source.Status.trim().toLowerCase()
      : '';

  if (!VALID_STATUSES.has(status)) {
    if (!enabled) status = 'disabled';
    else if (!installed) status = 'missing';
    else if (!paired) status = 'denied';
    else status = 'offline';
  }

  const count = Number(source.Devices);

  return {
    Enabled: enabled,
    Paired: paired,
    Installed: installed,
    Letter: cleanLetter(source.Letter),
    Mounted: cleanLetter(source.Mounted),
    Status: status,
    Message: typeof source.Message === 'string' ? source.Message.trim() : '',
    Devices: Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0
  };
}

function setText(node, value) {
  const text = value == null ? '' : String(value);
  if (node.textContent !== text) node.textContent = text;
}

function errorDetail(err) {
  if (err && typeof err.message === 'string' && err.message.trim()) {
    return err.message.trim();
  }
  if (typeof err === 'string' && err.trim()) return err.trim();
  return '';
}

function failureMessage(err, fallback) {
  const detail = errorDetail(err);
  return detail ? `${fallback}：${detail}` : fallback;
}

export function mountSettings(root) {
  let alive = true;
  let pollTimer = null;
  let pollInFlight = false;
  let mutationEpoch = 0;

  let setRunning = false;
  let setQueued = false;
  let retryPending = false;
  let openPending = false;
  let quitPending = false;

  let hasState = false;
  let current = normalizeExplorer(null);
  let desired = { Enabled: false, Letter: '' };
  let committed = { Enabled: false, Letter: '' };
  let stateError = '';

  let prefsLoaded = false;
  let prefsError = '';

  const statusPill = h('span', { class: 'pill' }, '读取中');
  const statusDesc = h(
    'span',
    { class: 'status-value' },
    '正在读取设备盘状态…'
  );
  const letterValue = h('span', { class: 'status-value' }, '—');
  const devicesValue = h('span', { class: 'status-value' }, '—');
  const statusMessage = h('div', {
    class: 'small muted status-message',
    hidden: true
  });

  const statusBlock = h(
    'div',
    { class: 'status-block' },
    h(
      'div',
      { class: 'status-grid' },
      h(
        'div',
        { class: 'status-item status-primary' },
        h('div', { class: 'small muted' }, '挂载状态'),
        statusDesc
      ),
      h(
        'div',
        { class: 'status-item' },
        h('div', { class: 'small muted' }, '盘符'),
        letterValue
      ),
      h(
        'div',
        { class: 'status-item' },
        h('div', { class: 'small muted' }, '可见设备'),
        devicesValue
      )
    ),
    statusMessage
  );

  const toggleInput = h('input', {
    type: 'checkbox',
    'aria-label': '启用设备盘'
  });
  toggleInput.checked = false;
  toggleInput.disabled = true;

  const enableRow = h(
    'div',
    { class: 'setting-row row' },
    h(
      'div',
      { class: 'grow setting-copy' },
      h('div', { class: 'setting-label' }, '启用设备盘'),
      h(
        'div',
        { class: 'small muted setting-hint' },
        '在 Windows 资源管理器中显示为只读磁盘'
      )
    ),
    h('label', { class: 'switch' }, toggleInput, h('span'))
  );

  const letterSelect = h(
    'select',
    { class: 'settings-select', 'aria-label': '挂载盘符' },
    [
      h('option', { value: '' }, '自动（优先 W，其次 D–Z）'),
      ...LETTERS.map((letter) => h('option', { value: letter }, `${letter}:`))
    ]
  );
  letterSelect.disabled = true;
  letterSelect.value = '';

  const knownLetters = new Set(LETTERS);

  const letterRow = h(
    'div',
    { class: 'setting-row row' },
    h(
      'div',
      { class: 'grow setting-copy' },
      h('div', { class: 'setting-label' }, '盘符'),
      h(
        'div',
        { class: 'small muted setting-hint' },
        '如指定的盘符已被占用，可改选其他盘符。'
      )
    ),
    letterSelect
  );

  const readOnlyNote = h(
    'div',
    { class: 'notice row settings-note' },
    icon('shield', 16),
    h(
      'span',
      { class: 'grow small muted' },
      '设备盘的只读限制不影响你为本机共享设置的读写权限。'
    )
  );

  const missingNotice = h(
    'div',
    { class: 'notice warn row settings-notice', hidden: true },
    icon('alert', 16),
    h(
      'span',
      { class: 'grow small' },
      '挂载设备盘需要安装 WinFsp。请先安装，然后点击“重新连接”。'
    )
  );

  const authNotice = h(
    'div',
    { class: 'notice warn row settings-notice', hidden: true },
    icon('alert', 16),
    h(
      'span',
      { class: 'grow small' },
      '当前客户端尚未获得浏览授权。请在网页端的“客户端浏览授权”中完成授权，然后点击“重新连接”。'
    )
  );

  const stateErrorText = h('span', { class: 'grow small' });
  const stateErrorNotice = h(
    'div',
    { class: 'notice warn row settings-notice', hidden: true },
    icon('alert', 16),
    stateErrorText
  );

  const openBtn = btn(
    '打开设备盘',
    () => {
      void handleOpen();
    },
    'primary',
    'open'
  );
  const retryBtn = btn(
    '重新连接',
    () => {
      void handleRetry();
    },
    'secondary',
    'refresh'
  );
  openBtn.disabled = true;
  retryBtn.disabled = true;

  const winfspRepo = 'https://github.com/winfsp/winfsp';
  const winfspCredit = h(
    'div',
    { class: 'drive-credit small muted' },
    'WinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos',
    ' · ',
    h('a', {
      href: winfspRepo,
      title: winfspRepo,
      rel: 'noreferrer noopener',
      onclick: async event => {
        event.preventDefault();
        try {
          await invoke('open_winfsp_repository');
        } catch (err) {
          toast(failureMessage(err, '无法打开 WinFsp 仓库'), 'error');
        }
      },
      onauxclick: event => event.preventDefault()
    }, 'WinFsp 仓库 ↗')
  );

  const explorerSection = h(
    'section',
    { class: 'panel settings-section' },
    h(
      'div',
      { class: 'section-head row' },
      h(
        'div',
        { class: 'row grow' },
        icon('drive', 18),
        h('h2', { class: 'section-title' }, '资源管理器')
      ),
      statusPill
    ),
    statusBlock,
    h('div', { class: 'setting-list' }, enableRow, letterRow),
    readOnlyNote,
    missingNotice,
    authNotice,
    stateErrorNotice,
    h('div', { class: 'actions settings-actions' }, openBtn, retryBtn),
    winfspCredit
  );

  const noDriveNote = h('div', { class: 'small muted', hidden: true },
    '此版本未包含设备盘。可在「设备文件」中浏览和下载文件。');

  const startupInput = h('input', {
    type: 'checkbox',
    'aria-label': '登录时自动启动'
  });
  startupInput.checked = false;
  startupInput.disabled = true;

  const menuInput = h('input', {
    type: 'checkbox',
    'aria-label': '文件夹右键菜单'
  });
  menuInput.checked = false;
  menuInput.disabled = true;

  const prefsNoticeText = h('span', { class: 'grow small' });
  const prefsNotice = h(
    'div',
    { class: 'notice warn row settings-notice', hidden: true },
    icon('alert', 16),
    prefsNoticeText
  );

  const integrationSection = h(
    'section',
    { class: 'panel settings-section' },
    h(
      'div',
      { class: 'section-head row' },
      h(
        'div',
        { class: 'row grow' },
        icon('computer', 18),
        h('h2', { class: 'section-title' }, 'Windows 集成')
      )
    ),
    h(
      'div',
      { class: 'setting-list' },
      h(
        'div',
        { class: 'setting-row row' },
        h(
          'div',
          { class: 'grow setting-copy' },
          h('div', { class: 'setting-label' }, '登录时自动启动'),
          h(
            'div',
            { class: 'small muted setting-hint' },
            '登录 Windows 后静默驻留托盘'
          )
        ),
        h('label', { class: 'switch' }, startupInput, h('span'))
      ),
      h(
        'div',
        { class: 'setting-row row' },
        h(
          'div',
          { class: 'grow setting-copy' },
          h('div', { class: 'setting-label' }, '文件夹右键菜单'),
          h(
            'div',
            { class: 'small muted setting-hint' },
            '将文件夹加入待选列表，确认后才会共享'
          )
        ),
        h('label', { class: 'switch' }, menuInput, h('span'))
      )
    ),
    prefsNotice
  );

  const quitBtn = btn(
    '退出 Folio',
    () => {
      void handleQuit();
    },
    'danger',
    'close'
  );

  const footer = h(
    'footer',
    { class: 'settings-footer row' },
    h(
      'div',
      { class: 'grow' },
      h(
        'div',
        { class: 'small settings-version' },
        'Folio 书匣 · Windows 版  1.5.0'
      ),
      h(
        'div',
        { class: 'small muted tray-hint' },
        '关闭窗口后程序将驻留系统托盘，可从托盘重新打开或退出。'
      )
    ),
    quitBtn
  );

  const page = h(
    'div',
    { class: 'settings-page' },
    h('header', { class: 'page-head' }, h('h1', null, '设置')),
    explorerSection,
    noDriveNote,
    integrationSection,
    footer
  );

  const prefState = {
    startup: {
      desired: false,
      committed: false,
      running: false,
      queued: false,
      input: startupInput,
      fallback: '登录时自动启动设置失败'
    },
    menu: {
      desired: false,
      committed: false,
      running: false,
      queued: false,
      input: menuInput,
      fallback: '文件夹右键菜单设置失败'
    }
  };

  function ensureLetterOption(letter) {
    if (!letter || knownLetters.has(letter)) return;
    knownLetters.add(letter);
    const option = h('option', { value: letter }, `${letter}:`);
    letterSelect.insertBefore(option, letterSelect.children[1] || null);
  }

  function syncControlValues(force = false, allowDuringSet = false) {
    const active = document.activeElement;
    const canSync = force || allowDuringSet || !setRunning;

    if (force || (canSync && active !== toggleInput)) {
      const checked = Boolean(desired.Enabled);
      if (toggleInput.checked !== checked) toggleInput.checked = checked;
    }

    if (force || (canSync && active !== letterSelect)) {
      ensureLetterOption(desired.Letter);
      if (letterSelect.value !== desired.Letter) {
        letterSelect.value = desired.Letter;
      }
    }
  }

  function syncControlAvailability(force = false) {
    const active = document.activeElement;

    const toggleDisabled = !hasState || retryPending;
    if (toggleInput.disabled !== toggleDisabled) {
      toggleInput.disabled = toggleDisabled;
    }

    const selectDisabled = !hasState || retryPending;

    if (force || active !== letterSelect) {
      if (letterSelect.disabled !== selectDisabled) {
        letterSelect.disabled = selectDisabled;
      }
    }
  }

  function syncControls(force = false, allowDuringSet = false) {
    syncControlValues(force, allowDuringSet);
    syncControlAvailability(force);
  }

  function renderExplorer() {
    let label = '读取中';
    let tone = '';
    let desc = '正在读取设备盘状态…';
    let letter = '—';
    let devices = '—';
    let detail = '';
    let missing = false;
    let auth = false;

    if (!hasState) {
      if (stateError) {
        label = '状态未知';
        tone = 'warn';
        desc = '暂时无法获取设备盘状态';
      }
    } else {
      const info = STATUS_COPY[current.Status] || STATUS_COPY.offline;
      label = info.label;
      tone = info.tone;
      desc = info.text;
      letter = current.Mounted ? `${current.Mounted}:` : '—';
      devices = `${current.Devices} 台`;
      detail = current.Message;
      if (detail === desc) detail = '';

      missing = !current.Installed || current.Status === 'missing';
      auth =
        current.Status === 'denied' ||
        (current.Installed && !current.Paired && current.Enabled);
    }

    setText(statusPill, label);
    statusPill.className = tone ? `pill ${tone}` : 'pill';
    setText(statusDesc, desc);
    setText(letterValue, letter);
    setText(devicesValue, devices);

    setText(statusMessage, detail);
    statusMessage.hidden = !detail;

    missingNotice.hidden = !missing;
    authNotice.hidden = !auth;

    setText(stateErrorText, stateError);
    stateErrorNotice.hidden = !stateError;
  }

  function updateButtons() {
    const stepping =
      current.Status === 'connecting' || current.Status === 'busy';

    const canOpen =
      hasState &&
      current.Enabled &&
      current.Status === 'mounted' &&
      Boolean(current.Mounted);

    openBtn.disabled =
      !canOpen || openPending || retryPending || setRunning;

    retryBtn.disabled =
      !hasState ||
      !current.Enabled ||
      stepping ||
      retryPending ||
      setRunning;
  }

  function applyServerState(
    raw,
    {
      preserveDesired = false,
      forceControls = false,
      allowDuringSet = false
    } = {}
  ) {
    const noDrive = raw?.Status === 'unsupported';
    explorerSection.hidden = noDrive;
    noDriveNote.hidden = !noDrive;
    const next = normalizeExplorer(raw);
    current = next;
    hasState = true;
    stateError = '';
    committed = { Enabled: next.Enabled, Letter: next.Letter };

    if (!preserveDesired) {
      desired = { ...committed };
      syncControls(forceControls, allowDuringSet);
    } else {
      syncControlAvailability(false);
    }

    renderExplorer();
    updateButtons();
  }

  function scheduleExplorerSet() {
    if (!alive || !hasState) return;
    if (setRunning) {
      setQueued = true;
      return;
    }
    void flushExplorerSet();
  }

  async function flushExplorerSet() {
    if (!alive || setRunning || !hasState) return;

    setRunning = true;
    setQueued = false;
    updateButtons();

    try {
      while (alive) {
        setQueued = false;

        const payload = {
          Enabled: Boolean(desired.Enabled),
          Letter: desired.Letter
        };

        if (
          payload.Enabled === committed.Enabled &&
          payload.Letter === committed.Letter
        ) {
          break;
        }

        mutationEpoch += 1;

        let raw;
        try {
          raw = await rpc('explorerSet', payload);
        } catch (err) {
          if (!alive) return;

          const newer =
            setQueued ||
            payload.Enabled !== desired.Enabled ||
            payload.Letter !== desired.Letter;

          if (newer) continue;

          desired = { ...committed };
          syncControls(true);
          renderExplorer();
          updateButtons();
          toast(failureMessage(err, '更新设备盘设置失败'), 'error');
          break;
        }

        if (!alive) return;

        const newer =
          setQueued ||
          payload.Enabled !== desired.Enabled ||
          payload.Letter !== desired.Letter;

        applyServerState(raw, {
          preserveDesired: newer,
          allowDuringSet: true
        });

        if (newer) continue;
        break;
      }
    } finally {
      setRunning = false;
      if (alive) {
        syncControlAvailability();
        updateButtons();
      }
    }
  }

  async function refreshExplorer() {
    if (
      !alive ||
      pollInFlight ||
      setRunning ||
      retryPending
    ) {
      return;
    }

    pollInFlight = true;
    const epoch = mutationEpoch;

    try {
      const raw = await rpc('explorerState');
      if (
        !alive ||
        epoch !== mutationEpoch ||
        setRunning ||
        retryPending
      ) {
        return;
      }
      applyServerState(raw);
    } catch (err) {
      if (
        !alive ||
        epoch !== mutationEpoch ||
        setRunning ||
        retryPending
      ) {
        return;
      }
      stateError = failureMessage(err, '无法读取设备盘状态');
      renderExplorer();
    } finally {
      pollInFlight = false;
    }
  }

  function onToggleChange() {
    if (!alive) return;
    if (!hasState || retryPending) {
      syncControls(true);
      return;
    }

    desired = {
      ...desired,
      Enabled: Boolean(toggleInput.checked)
    };
    syncControlAvailability();
    scheduleExplorerSet();
  }

  function onLetterChange() {
    if (!alive) return;
    if (!hasState || retryPending) {
      syncControls(true);
      return;
    }

    const next = cleanLetter(letterSelect.value);
    if (letterSelect.value !== next) letterSelect.value = next;

    desired = { ...desired, Letter: next };
    scheduleExplorerSet();
  }

  function onExplorerBlur() {
    if (!alive || !hasState) return;
    syncControls(false, true);
  }

  async function handleOpen() {
    if (!alive || openPending || openBtn.disabled) return;

    openPending = true;
    updateButtons();

    try {
      await rpc('explorerOpen');
    } catch (err) {
      if (alive) {
        toast(failureMessage(err, '无法打开设备盘'), 'error');
      }
    } finally {
      openPending = false;
      if (alive) updateButtons();
    }
  }

  async function handleRetry() {
    if (!alive || retryPending || setRunning || retryBtn.disabled) {
      return;
    }

    retryPending = true;
    mutationEpoch += 1;
    syncControlAvailability();
    updateButtons();

    try {
      const raw = await rpc('explorerRetry');
      if (!alive) return;
      applyServerState(raw, { allowDuringSet: true });
    } catch (err) {
      if (alive) {
        toast(failureMessage(err, '重新连接失败'), 'error');
      }
    } finally {
      retryPending = false;
      if (alive) {
        syncControlAvailability();
        updateButtons();
      }
    }
  }

  function syncPrefs(force = false) {
    startupInput.disabled = !prefsLoaded;
    menuInput.disabled = !prefsLoaded;

    if (!prefsLoaded) return;

    const active = document.activeElement;

    if (force || active !== startupInput) {
      const checked = Boolean(prefState.startup.desired);
      if (startupInput.checked !== checked) {
        startupInput.checked = checked;
      }
    }

    if (force || active !== menuInput) {
      const checked = Boolean(prefState.menu.desired);
      if (menuInput.checked !== checked) {
        menuInput.checked = checked;
      }
    }
  }

  function renderPrefsNotice() {
    setText(prefsNoticeText, prefsError);
    prefsNotice.hidden = !prefsError;
  }

  async function loadPreferences() {
    try {
      const raw = await invoke('preferences');
      if (!alive) return;

      const source = raw && typeof raw === 'object' ? raw : {};

      prefState.startup.committed = Boolean(source.startup);
      prefState.menu.committed = Boolean(source.menu);
      prefState.startup.desired = prefState.startup.committed;
      prefState.menu.desired = prefState.menu.committed;

      prefsLoaded = true;
      prefsError = '';

      syncPrefs(true);
      renderPrefsNotice();
    } catch (err) {
      if (!alive) return;

      prefsLoaded = false;
      prefsError = failureMessage(err, '无法读取 Windows 集成设置');

      syncPrefs(true);
      renderPrefsNotice();
    }
  }

  function handlePrefChange(key) {
    const s = prefState[key];

    if (!alive || !prefsLoaded) {
      if (alive) s.input.checked = Boolean(s.desired);
      return;
    }

    s.desired = Boolean(s.input.checked);
    queuePreference(key);
  }

  function blurPref(key) {
    if (!alive || !prefsLoaded) return;
    const s = prefState[key];
    const checked = Boolean(s.desired);
    if (s.input.checked !== checked) s.input.checked = checked;
  }

  function queuePreference(key) {
    if (!alive || !prefsLoaded) return;

    const s = prefState[key];
    if (s.running) {
      s.queued = true;
      return;
    }

    void runPreference(key);
  }

  async function runPreference(key) {
    const s = prefState[key];
    s.running = true;

    try {
      while (alive) {
        s.queued = false;

        const target = Boolean(s.desired);
        if (target === Boolean(s.committed)) break;

        let raw;
        try {
          raw = await invoke('preference', {
            key,
            enabled: target
          });
        } catch (err) {
          if (!alive) return;

          const newer = s.queued || s.desired !== target;
          if (newer) continue;

          s.desired = Boolean(s.committed);
          s.input.checked = s.desired;
          toast(failureMessage(err, s.fallback), 'error');
          break;
        }

        if (!alive) return;

        const rawValue =
          raw && typeof raw === 'object' ? raw[key] : undefined;
        const serverValue =
          typeof rawValue === 'boolean' ? rawValue : target;

        s.committed = serverValue;

        const newer = s.queued || s.desired !== target;
        if (newer) continue;

        s.desired = serverValue;
        if (document.activeElement !== s.input) {
          s.input.checked = s.desired;
        }
        break;
      }
    } finally {
      s.running = false;
    }
  }

  function onStartupChange() {
    handlePrefChange('startup');
  }

  function onMenuChange() {
    handlePrefChange('menu');
  }

  function onStartupBlur() {
    blurPref('startup');
  }

  function onMenuBlur() {
    blurPref('menu');
  }

  async function handleQuit() {
    if (!alive || quitPending) return;

    quitPending = true;
    quitBtn.disabled = true;

    try {
      await invoke('quit_app');
    } catch (err) {
      if (alive) {
        toast(failureMessage(err, '退出失败'), 'error');
      }
    } finally {
      quitPending = false;
      if (alive) quitBtn.disabled = false;
    }
  }

  toggleInput.addEventListener('change', onToggleChange);
  toggleInput.addEventListener('blur', onExplorerBlur);
  letterSelect.addEventListener('change', onLetterChange);
  letterSelect.addEventListener('blur', onExplorerBlur);

  startupInput.addEventListener('change', onStartupChange);
  startupInput.addEventListener('blur', onStartupBlur);
  menuInput.addEventListener('change', onMenuChange);
  menuInput.addEventListener('blur', onMenuBlur);

  root.append(page);

  renderExplorer();
  updateButtons();
  syncControls(true);
  syncPrefs(true);
  renderPrefsNotice();

  void refreshExplorer();
  void loadPreferences();

  pollTimer = setInterval(() => {
    void refreshExplorer();
  }, POLL_INTERVAL);

  return () => {
    if (!alive) return;
    alive = false;

    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }

    toggleInput.removeEventListener('change', onToggleChange);
    toggleInput.removeEventListener('blur', onExplorerBlur);
    letterSelect.removeEventListener('change', onLetterChange);
    letterSelect.removeEventListener('blur', onExplorerBlur);

    startupInput.removeEventListener('change', onStartupChange);
    startupInput.removeEventListener('blur', onStartupBlur);
    menuInput.removeEventListener('change', onMenuChange);
    menuInput.removeEventListener('blur', onMenuBlur);

    if (page.parentNode) page.remove();
  };
}
