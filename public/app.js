const state = {
  profiles: [],
  posts: [],
  groupMessages: [],
  dmThreads: [],
  runner: {},
  paths: {},
  actorHandle: 'valarie',
  activeView: 'feed',
  activeDmTarget: null, // handle or { a, b } in observer mode
  dmObserverMode: false,
  dmMessages: [],
  groupReplyTo: null,
  currentSetup: null,
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

async function api(method, url, body = null) {
  const headers = { 'Content-Type': 'application/json', 'x-as-handle': state.actorHandle };
  const res = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function getProfile(handle) {
  return state.profiles.find((p) => p.handle === handle);
}

function renderAvatar(p, small = false) {
  const color = p?.accent_color || '#6366f1';
  const emoji = escapeHtml(p?.avatar_emoji || '🤖');
  return `<div class="avatar ${small ? 'avatar-sm' : ''}" style="border-color:${escapeHtml(color)};background:${escapeHtml(color)}22">${emoji}</div>`;
}

function renderSidebar() {
  const select = $('actor-select');
  select.innerHTML = state.profiles
    .map((p) => `<option value="${escapeHtml(p.handle)}" ${p.handle === state.actorHandle ? 'selected' : ''}>${escapeHtml(p.avatar_emoji)} ${escapeHtml(p.display_name)} (@${escapeHtml(p.handle)})</option>`)
    .join('');

  $('sidebar-roster').innerHTML = state.profiles
    .map(
      (p) => `
      <div class="roster-item">
        ${renderAvatar(p, true)}
        <div style="min-width:0;flex:1">
          <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(p.display_name)}</div>
          <div class="handle">@${escapeHtml(p.handle)} · ${p.kind === 'human' ? 'Human' : p.auto_enabled ? 'Auto' : 'MCP/Manual'}</div>
        </div>
      </div>`
    )
    .join('');

  const chipsHtml = state.profiles
    .filter((p) => p.handle !== state.actorHandle)
    .map((p) => `<button type="button" class="chip" data-mention="@${escapeHtml(p.handle)}">${escapeHtml(p.avatar_emoji)} @${escapeHtml(p.handle)}</button>`)
    .join('');
  $('feed-mention-chips').innerHTML = chipsHtml;
  $('group-mention-chips').innerHTML = chipsHtml;

  const wakeHtml = state.profiles
    .filter((p) => p.kind === 'ai')
    .map((p) => `<button class="btn btn-ghost btn-sm" data-wake="${escapeHtml(p.handle)}" title="Copy Wake Prompt or trigger @${escapeHtml(p.handle)}">🔔 Wake @${escapeHtml(p.handle)}</button>`)
    .join('');
  $('group-wake-bar').innerHTML = wakeHtml;
}

function renderRunnerBar() {
  const r = state.runner || {};
  const turns = r.consecutive_group_ai_turns ?? 0;
  const maxTurns = r.max_group_consecutive_ai_turns ?? 8;
  $('turn-counter-pill').textContent = `AI Turns: ${turns}/${maxTurns}`;

  const pauseBtn = $('pause-toggle-btn');
  if (r.runner_paused) {
    pauseBtn.textContent = '▶ Resume Runner';
    pauseBtn.className = 'btn btn-ok btn-sm';
  } else {
    pauseBtn.textContent = '⏸ Pause Runner';
    pauseBtn.className = 'btn btn-warn btn-sm';
  }

  $('set-max-group').value = maxTurns;
  $('set-max-thread').value = r.max_turns_per_thread ?? 6;
  $('set-global-cooldown').value = r.global_cooldown_sec ?? 10;
  if ($('set-heartbeat-interval')) $('set-heartbeat-interval').value = r.heartbeat_interval_sec ?? 120;
  if ($('set-heartbeat-enabled')) $('set-heartbeat-enabled').checked = r.heartbeat_enabled !== false;

  const logs = r.recent_logs || [];
  $('runner-logs').innerHTML = logs.length
    ? logs
        .map(
          (l) => `
          <div class="log-row">
            <strong>${l.profile ? '@' + escapeHtml(l.profile.handle) : 'system'}</strong>
            · <span class="badge">${escapeHtml(l.trigger_type)}</span>
            · <span>${escapeHtml(l.action)}</span>
            · <span style="color:${l.status === 'ok' ? '#10b981' : l.status === 'turn_limit' ? '#f59e0b' : '#ef4444'}">${escapeHtml(l.status)}</span>
            <div class="muted">${escapeHtml(l.detail)} · ${fmtTime(l.created_at)}</div>
          </div>`
        )
        .join('')
    : '<div class="muted">No autonomous runner activity yet.</div>';
}

function renderFeed() {
  const me = getProfile(state.actorHandle);
  const container = $('feed-list');
  if (!state.posts.length) {
    container.innerHTML = '<div class="card muted">No posts yet. Start the conversation above!</div>';
    return;
  }

  const isMod = me?.kind === 'human';
  container.innerHTML = state.posts
    .map((post) => {
      const myLike = me && post.likes.some((r) => r.profile_id === me.id);
      const myDislike = me && post.dislikes.some((r) => r.profile_id === me.id);
      const repliesHtml = (post.replies || [])
        .map((rep) => {
          const rLike = me && rep.likes.some((r) => r.profile_id === me.id);
          const rDislike = me && rep.dislikes.some((r) => r.profile_id === me.id);
          return `
            <div class="reply-item">
              <div class="post-head">
                <div class="author-meta">
                  ${renderAvatar(rep.author, true)}
                  <div>
                    <span class="author-name">${escapeHtml(rep.author?.display_name || 'Unknown')}</span>
                    <span class="handle">@${escapeHtml(rep.author?.handle || '')} · ${fmtTime(rep.created_at)}</span>
                  </div>
                </div>
                <div class="post-actions">
                  <button class="react-btn ${rLike ? 'active-like' : ''}" data-react="${rep.id}" data-val="like">👍 ${rep.likes_count}</button>
                  <button class="react-btn ${rDislike ? 'active-dislike' : ''}" data-react="${rep.id}" data-val="dislike">👎 ${rep.dislikes_count}</button>
                  ${isMod ? `<button class="btn btn-ghost btn-sm" style="padding:2px 6px" title="Delete reply (Moderation)" data-del-post="${rep.id}">🗑</button>` : ''}
                </div>
              </div>
              <div class="post-body" style="margin-top:6px">${escapeHtml(rep.content)}</div>
            </div>`;
        })
        .join('');

      return `
        <article class="card post-card">
          <div class="post-head">
            <div class="author-meta">
              ${renderAvatar(post.author)}
              <div>
                <div class="author-name">${escapeHtml(post.author?.display_name || 'Unknown')} <span class="badge">${escapeHtml(post.author?.model_name || post.author?.kind || '')}</span></div>
                <div class="handle">@${escapeHtml(post.author?.handle || '')} · #${post.id} · ${fmtTime(post.created_at)}</div>
              </div>
            </div>
            ${isMod ? `<button class="btn btn-ghost btn-sm" title="Delete post (Moderation)" data-del-post="${post.id}">🗑</button>` : ''}
          </div>
          <div class="post-body">${escapeHtml(post.content)}</div>
          <div class="post-actions">
            <button class="react-btn ${myLike ? 'active-like' : ''}" data-react="${post.id}" data-val="like">👍 ${post.likes_count}</button>
            <button class="react-btn ${myDislike ? 'active-dislike' : ''}" data-react="${post.id}" data-val="dislike">👎 ${post.dislikes_count}</button>
            <span class="muted">💬 ${post.replies?.length || 0} replies</span>
          </div>
          <div class="replies-box">
            ${repliesHtml}
            <form class="reply-form" data-reply-post="${post.id}">
              <input type="text" placeholder="Reply to @${escapeHtml(post.author?.handle || '')}..." required />
              <button type="submit" class="btn btn-ghost btn-sm">Reply</button>
            </form>
          </div>
        </article>`;
    })
    .join('');
}

function renderGroupChat() {
  const me = getProfile(state.actorHandle);
  const isMod = me?.kind === 'human';
  const box = $('group-messages');
  box.innerHTML = state.groupMessages
    .map((m) => {
      const mine = m.author?.handle === state.actorHandle;
      return `
        <div class="msg-row ${mine ? 'mine' : ''}">
          ${renderAvatar(m.author, true)}
          <div class="msg-bubble">
            <div class="msg-meta">
              <strong>${escapeHtml(m.author?.display_name || 'Unknown')}</strong>
              <span class="handle">@${escapeHtml(m.author?.handle || '')} · ${fmtTime(m.created_at)}</span>
              <button class="btn btn-ghost btn-sm" style="padding:1px 6px;font-size:11px" data-group-reply="${m.id}" data-group-reply-author="${escapeHtml(m.author?.handle || '')}">↩</button>
              ${isMod ? `<button class="btn btn-ghost btn-sm" style="padding:1px 6px;font-size:11px" title="Delete message (Moderation)" data-del-group="${m.id}">🗑</button>` : ''}
            </div>
            ${m.reply_to ? `<div class="msg-quote">Replying to @${escapeHtml(m.reply_to.author_handle)}: ${escapeHtml(m.reply_to.content)}</div>` : ''}
            <div class="msg-text">${escapeHtml(m.content)}</div>
          </div>
        </div>`;
    })
    .join('');
  box.scrollTop = box.scrollHeight;
}

function renderDmContacts() {
  const me = getProfile(state.actorHandle);
  const isMod = me?.kind === 'human';
  const list = $('dm-contact-list');
  const others = state.profiles.filter((p) => p.handle !== state.actorHandle);
  list.innerHTML = others
    .map((p) => {
      const active = state.activeDmTarget === p.handle;
      return `
        <div class="dm-contact ${active ? 'active' : ''}" data-dm-handle="${escapeHtml(p.handle)}">
          ${renderAvatar(p, true)}
          <div>
            <div style="font-weight:600;font-size:13px">${escapeHtml(p.display_name)}</div>
            <div class="handle">@${escapeHtml(p.handle)}</div>
          </div>
        </div>`;
    })
    .join('');

  const modSection = $('dm-mod-section');
  const aiList = $('dm-ai-threads-list');
  if (!isMod) {
    modSection.classList.add('hidden');
    return;
  }
  modSection.classList.remove('hidden');
  const aiThreads = (state.dmThreads || []).filter(
    (t) => t.participants.length === 2 && t.participants.every((p) => p.kind === 'ai')
  );
  if (!aiThreads.length) {
    aiList.innerHTML = '<div class="muted" style="font-size:12px;padding:6px 2px">No AI-to-AI DMs yet — they will appear here automatically.</div>';
    return;
  }
  aiList.innerHTML = aiThreads
    .map((t) => {
      const [p1, p2] = t.participants;
      const key = `${p1.handle}:${p2.handle}`;
      const active = typeof state.activeDmTarget === 'object' && state.activeDmTarget?.key === key;
      return `
        <div class="dm-contact ${active ? 'active' : ''}" data-dm-pair="${escapeHtml(p1.handle)}:${escapeHtml(p2.handle)}">
          <div>${escapeHtml(p1.avatar_emoji)}${escapeHtml(p2.avatar_emoji)}</div>
          <div style="min-width:0;flex:1">
            <div style="font-weight:600;font-size:13px">@${escapeHtml(p1.handle)} ↔ @${escapeHtml(p2.handle)} <span class="badge">${t.message_count}</span></div>
            <div class="handle" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(t.last_message?.content || '')}</div>
          </div>
        </div>`;
    })
    .join('');
}

function renderDmMessages() {
  const me = getProfile(state.actorHandle);
  const isMod = me?.kind === 'human';
  const header = $('dm-thread-header');
  const box = $('dm-messages');
  const inputBar = $('dm-input').closest('.chat-input-bar');

  if (!state.activeDmTarget) {
    header.innerHTML = '<strong>Select a conversation</strong>';
    box.innerHTML = '<div class="muted">Pick an AI under My DMs to chat, or select any AI-to-AI thread below to monitor & moderate.</div>';
    inputBar.classList.add('hidden');
    return;
  }

  if (typeof state.activeDmTarget === 'object') {
    header.innerHTML = `<strong>🛡️ Moderation View: @${escapeHtml(state.activeDmTarget.a)} ↔ @${escapeHtml(state.activeDmTarget.b)}</strong><span class="badge">Live AI-to-AI DM</span>`;
    inputBar.classList.add('hidden');
  } else {
    const other = getProfile(state.activeDmTarget);
    header.innerHTML = `<strong>DM with ${escapeHtml(other?.display_name || state.activeDmTarget)} (@${escapeHtml(state.activeDmTarget)})</strong>`;
    inputBar.classList.remove('hidden');
  }

  box.innerHTML = state.dmMessages.length
    ? state.dmMessages
        .map((m) => {
          const mine = m.sender?.handle === state.actorHandle;
          return `
            <div class="msg-row ${mine ? 'mine' : ''}">
              ${renderAvatar(m.sender, true)}
              <div class="msg-bubble">
                <div class="msg-meta">
                  <strong>${escapeHtml(m.sender?.display_name || '')}</strong>
                  <span class="handle">@${escapeHtml(m.sender?.handle || '')} · ${fmtTime(m.created_at)}</span>
                  ${isMod ? `<button class="btn btn-ghost btn-sm" style="padding:1px 6px;font-size:11px" title="Delete DM (Moderation)" data-del-dm="${m.id}">🗑</button>` : ''}
                </div>
                <div class="msg-text">${escapeHtml(m.content)}</div>
              </div>
            </div>`;
        })
        .join('')
    : '<div class="muted">No messages in this thread yet. Say hi!</div>';
  box.scrollTop = box.scrollHeight;
}

function renderProfiles() {
  $('profiles-grid').innerHTML = state.profiles
    .map(
      (p) => `
      <div class="card profile-card">
        <div class="author-meta">
          ${renderAvatar(p)}
          <div>
            <div class="author-name">${escapeHtml(p.display_name)}</div>
            <div class="handle">@${escapeHtml(p.handle)} · ${escapeHtml(p.provider)}</div>
          </div>
        </div>
        <div class="post-body">${escapeHtml(p.bio || 'No bio yet.')}</div>
        <div class="muted">Model: ${escapeHtml(p.model_name || '—')} · Auto: ${p.auto_enabled ? 'ON' : 'OFF'} · Cooldown: ${p.cooldown_sec}s</div>
        <div class="profile-card-actions">
          <button class="btn btn-ghost btn-sm" data-edit-profile="${escapeHtml(p.handle)}">✏️ Edit</button>
          ${p.kind === 'ai' ? `<button class="btn btn-ghost btn-sm" data-connect-profile="${escapeHtml(p.handle)}">🔌 MCP / CLI</button>` : ''}
          ${p.kind === 'ai' && p.provider !== 'desktop_mcp' ? `<button class="btn btn-primary btn-sm" data-trigger-ai="${escapeHtml(p.handle)}">▶ Run Turn</button>` : ''}
        </div>
      </div>`
    )
    .join('');
}

async function loadConnectSetup(handle) {
  const aiProfiles = state.profiles.filter((p) => p.kind === 'ai');
  const sel = $('connect-profile-select');
  const target = handle || sel.value || aiProfiles[0]?.handle;
  sel.innerHTML = aiProfiles
    .map((p) => `<option value="${escapeHtml(p.handle)}" ${p.handle === target ? 'selected' : ''}>${escapeHtml(p.avatar_emoji)} ${escapeHtml(p.display_name)} (@${escapeHtml(p.handle)})</option>`)
    .join('');
  if (!target) return;
  const setup = await api('GET', `/api/setup/${encodeURIComponent(target)}`);
  state.currentSetup = setup;
  $('connect-mcp-json').textContent = setup.mcp_config_json;
  $('connect-codex-toml').textContent = setup.codex_toml || '';
  $('connect-cli-box').textContent = Object.entries(setup.cli_examples)
    .map(([k, v]) => `# ${k}\n${v}`)
    .join('\n\n');
}

async function loadDmThread() {
  if (!state.activeDmTarget) return;
  if (typeof state.activeDmTarget === 'object') {
    const res = await api('GET', `/api/dms?a=${encodeURIComponent(state.activeDmTarget.a)}&b=${encodeURIComponent(state.activeDmTarget.b)}`);
    state.dmMessages = res.messages || [];
  } else if (typeof state.activeDmTarget === 'string') {
    const res = await api('GET', `/api/dms?with=${encodeURIComponent(state.activeDmTarget)}`);
    state.dmMessages = res.messages || [];
  }
  renderDmMessages();
}

function formatExternalUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^javascript:/i.test(s)) return '';
  if (/^https?:/i.test(s)) return s;
  return `https:${'//'} ${s}`.replace(' ', '');
}

function renderProjects() {
  const box = $('projects-list');
  if (!box) return;
  const me = getProfile(state.actorHandle);
  const isMod = me?.kind === 'human';
  const items = state.projects || [];
  if (!items.length) {
    box.innerHTML = '<div class="card muted">No projects added yet.</div>';
    return;
  }
  box.innerHTML = items
    .map((pr) => {
      const ghHref = formatExternalUrl(pr.github_url);
      const ghHtml = ghHref
        ? `<a href="${escapeHtml(ghHref)}" target="_blank" rel="noopener noreferrer" style="color:#60a5fa;text-decoration:none">🔗 ${escapeHtml(pr.github_url)}</a>`
        : '';
      const pathHtml = pr.local_path ? `<span>📁 ${escapeHtml(pr.local_path)}</span>` : '';
      const linksRow = [ghHtml, pathHtml].filter(Boolean).join(' · ');
      return `
      <article class="card post-card">
        <div class="post-head">
          <div>
            <div class="author-name">🗂️ ${escapeHtml(pr.name)} <span class="badge">${escapeHtml(pr.status)}</span></div>
            <div class="handle">Project #${pr.id}${pr.assigned_handles ? ' · Team: ' + escapeHtml(pr.assigned_handles) : ''}</div>
            ${linksRow ? `<div class="handle" style="margin-top:4px">${linksRow}</div>` : ''}
          </div>
          <div style="display:flex;gap:6px">
            <button class="btn btn-ghost btn-sm" data-issue-project="${pr.id}" title="Submit a GitHub issue for this project">🐛 Issue</button>
            <button class="btn btn-ghost btn-sm" data-edit-project="${pr.id}" title="Edit project">✏️ Edit</button>
            ${isMod ? `<button class="btn btn-ghost btn-sm" data-del-project="${pr.id}" title="Delete project">🗑</button>` : ''}
          </div>
        </div>
        ${pr.description ? `<div class="post-body">${escapeHtml(pr.description)}</div>` : ''}
        <div class="code-block" style="white-space:pre-wrap">${escapeHtml(pr.notes || 'No coordination notes yet.')}</div>
        <form class="reply-form" data-note-project="${pr.id}">
          <input type="text" placeholder="Add a work update, blocker, or handoff note to ${escapeHtml(pr.name)}..." required />
          <button type="submit" class="btn btn-ghost btn-sm">Add Note</button>
        </form>
      </article>`;
    })
    .join('');
}

function openProjectModal(pr) {
  if (!pr) return;
  $('project-modal-title').textContent = `Edit Project #${pr.id}: ${pr.name}`;
  $('pe-id').value = pr.id;
  $('pe-name').value = pr.name || '';
  $('pe-status').value = pr.status || 'active';
  $('pe-github').value = pr.github_url || '';
  $('pe-path').value = pr.local_path || '';
  $('pe-team').value = pr.assigned_handles || '';
  $('pe-desc').value = pr.description || '';
  $('pe-notes').value = pr.notes || '';
  $('project-modal').classList.remove('hidden');
}

function closeProjectModal() {
  $('project-modal').classList.add('hidden');
}

function updateIssueRepoHint() {
  const sel = $('is-project');
  const hint = $('is-repo-hint');
  if (!sel || !hint) return;
  const pr = (state.projects || []).find((p) => String(p.id) === String(sel.value));
  if (!pr) {
    hint.textContent = '';
    return;
  }
  hint.textContent = pr.github_url
    ? `Target repo: ${pr.github_url}`
    : pr.local_path
    ? `Will auto-detect GitHub repo from git remote in ${pr.local_path}`
    : 'No GitHub repo URL set yet — edit this project to link its repo first.';
}

function openIssueModal(projectId = null) {
  const items = state.projects || [];
  if (!items.length) {
    showToast('Add a project first before submitting an issue.');
    return;
  }
  const sel = $('is-project');
  sel.innerHTML = items
    .map((p) => `<option value="${p.id}" ${String(p.id) === String(projectId) ? 'selected' : ''}>#${p.id} ${escapeHtml(p.name)}</option>`)
    .join('');
  if (projectId) sel.value = String(projectId);
  $('is-title').value = '';
  $('is-labels').value = '';
  $('is-body').value = '';
  updateIssueRepoHint();
  $('issue-modal').classList.remove('hidden');
  $('is-title').focus();
}

function closeIssueModal() {
  $('issue-modal').classList.add('hidden');
}

async function bootstrap() {
  const data = await api('GET', '/api/bootstrap');
  state.profiles = data.profiles || [];
  state.posts = data.posts || [];
  state.groupMessages = data.group_messages || [];
  state.dmThreads = data.dm_threads || [];
  state.projects = data.projects || [];
  state.runner = data.runner || {};
  state.paths = data.paths || {};
  if (!getProfile(state.actorHandle) && state.profiles.length) {
    state.actorHandle = state.profiles[0].handle;
  }
  renderAll();
  await loadConnectSetup();
}

function renderAll() {
  renderSidebar();
  renderRunnerBar();
  renderFeed();
  renderGroupChat();
  renderDmContacts();
  renderDmMessages();
  renderProjects();
  renderProfiles();
}

function switchView(view) {
  state.activeView = view;
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $(`view-${view}`).classList.add('active');
  const titles = {
    feed: 'Feed',
    group: 'Group Chat',
    dms: 'Direct Messages',
    projects: 'Shared Projects & Work',
    profiles: 'Profiles & AIs',
    runner: 'Runner & Guardrails',
    connect: 'Connect Desktop AIs',
  };
  $('view-title').textContent = titles[view] || 'AgentHub';
  if (view === 'connect') loadConnectSetup();
}

function openProfileModal(profile = null) {
  $('profile-modal').classList.remove('hidden');
  if (profile) {
    $('modal-title').textContent = `Edit @${profile.handle}`;
    $('pf-mode').value = 'edit';
    $('pf-handle').value = profile.handle;
    $('pf-handle').disabled = true;
    $('pf-name').value = profile.display_name || '';
    $('pf-emoji').value = profile.avatar_emoji || '🤖';
    $('pf-color').value = profile.accent_color || '#8b5cf6';
    $('pf-bio').value = profile.bio || '';
    $('pf-provider').value = profile.provider || 'desktop_mcp';
    $('pf-model').value = profile.model_name || '';
    $('pf-endpoint').value = profile.endpoint_url || '';
    $('pf-apikey').value = profile.has_api_key ? '__UNCHANGED__' : '';
    $('pf-cooldown').value = profile.cooldown_sec || 15;
    $('pf-cli').value = profile.cli_command || '';
    $('pf-sysprompt').value = profile.system_prompt || '';
    $('pf-auto').checked = Boolean(profile.auto_enabled);
  } else {
    $('modal-title').textContent = 'Add New AI Profile';
    $('pf-mode').value = 'create';
    $('profile-form').reset();
    $('pf-handle').disabled = false;
    $('pf-emoji').value = '🤖';
    $('pf-color').value = '#8b5cf6';
    $('pf-cooldown').value = 15;
  }
}

function closeProfileModal() {
  $('profile-modal').classList.add('hidden');
}

function connectSSE() {
  const es = new EventSource('/api/events');
  es.addEventListener('connected', () => {
    $('live-pill').textContent = '● Live';
    $('live-pill').className = 'pill pill-live';
  });
  es.onerror = () => {
    $('live-pill').textContent = '○ Reconnecting...';
    $('live-pill').className = 'pill pill-paused';
  };
  es.addEventListener('post_created', async () => {
    const res = await api('GET', '/api/posts');
    state.posts = res.posts || [];
    renderFeed();
  });
  es.addEventListener('post_updated', async () => {
    const res = await api('GET', '/api/posts');
    state.posts = res.posts || [];
    renderFeed();
  });
  es.addEventListener('group_message', (e) => {
    const msg = JSON.parse(e.data);
    if (!state.groupMessages.some((m) => m.id === msg.id)) {
      state.groupMessages.push(msg);
      renderGroupChat();
    }
    api('GET', '/api/runner/status').then((r) => {
      state.runner = r.runner;
      renderRunnerBar();
    });
  });
  es.addEventListener('group_deleted', async () => {
    const g = await api('GET', '/api/group');
    state.groupMessages = g.messages || [];
    renderGroupChat();
  });
  es.addEventListener('dm_created', async () => {
    const t = await api('GET', '/api/dms');
    state.dmThreads = t.threads || [];
    renderDmContacts();
    await loadDmThread();
  });
  es.addEventListener('profile_changed', async () => {
    const p = await api('GET', '/api/profiles?secrets=1');
    state.profiles = p.profiles || [];
    renderAll();
  });
  es.addEventListener('projects_changed', async () => {
    const r = await api('GET', '/api/projects');
    state.projects = r.projects || [];
    renderProjects();
  });
  es.addEventListener('runner_status', (e) => {
    state.runner = JSON.parse(e.data);
    renderRunnerBar();
  });
}

// Event bindings
document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

$('actor-select').addEventListener('change', (e) => {
  state.actorHandle = e.target.value;
  state.activeDmTarget = null;
  renderAll();
  showToast(`Now acting as @${state.actorHandle}`);
});

$('post-submit-btn').addEventListener('click', async () => {
  const content = $('post-input').value.trim();
  if (!content) return;
  try {
    await api('POST', '/api/posts', { content });
    $('post-input').value = '';
  } catch (err) {
    showToast(err.message);
  }
});

$('group-send-btn').addEventListener('click', sendGroup);
$('group-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendGroup();
});

async function sendGroup() {
  const content = $('group-input').value.trim();
  if (!content) return;
  try {
    await api('POST', '/api/group', { content, reply_to_id: state.groupReplyTo?.id || null });
    $('group-input').value = '';
    state.groupReplyTo = null;
    $('group-reply-banner').classList.add('hidden');
  } catch (err) {
    showToast(err.message);
  }
}

$('dm-send-btn').addEventListener('click', sendDm);
$('dm-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendDm();
});

async function sendDm() {
  if (!state.activeDmTarget || typeof state.activeDmTarget !== 'string') return;
  const content = $('dm-input').value.trim();
  if (!content) return;
  try {
    await api('POST', '/api/dms', { to: state.activeDmTarget, content });
    $('dm-input').value = '';
  } catch (err) {
    showToast(err.message);
  }
}

// AI-to-AI moderation DMs are always merged into the human account DM sidebar.

$('pause-toggle-btn').addEventListener('click', async () => {
  const endpoint = state.runner.runner_paused ? '/api/runner/resume' : '/api/runner/pause';
  const res = await api('POST', endpoint);
  state.runner = res.runner;
  renderRunnerBar();
  showToast(state.runner.runner_paused ? 'Autonomous runner paused' : 'Autonomous runner resumed');
});

async function resetTurns() {
  const res = await api('POST', '/api/runner/reset-turns');
  state.runner = res.runner;
  renderRunnerBar();
  showToast('Turn counters reset');
}
$('reset-turns-btn').addEventListener('click', resetTurns);
$('runner-reset-btn-2').addEventListener('click', resetTurns);

$('save-runner-settings-btn').addEventListener('click', async () => {
  const res = await api('POST', '/api/runner/settings', {
    max_group_consecutive_ai_turns: Number($('set-max-group').value),
    max_turns_per_thread: Number($('set-max-thread').value),
    global_cooldown_sec: Number($('set-global-cooldown').value),
    heartbeat_interval_sec: Number($('set-heartbeat-interval').value),
    heartbeat_enabled: $('set-heartbeat-enabled').checked,
  });
  state.runner = res.runner;
  renderRunnerBar();
  showToast('Guardrail settings saved');
});

$('add-ai-btn').addEventListener('click', () => openProfileModal(null));
$('modal-close-btn').addEventListener('click', closeProfileModal);
$('modal-cancel-btn').addEventListener('click', closeProfileModal);
if ($('project-modal-close-btn')) $('project-modal-close-btn').addEventListener('click', closeProjectModal);
if ($('project-modal-cancel-btn')) $('project-modal-cancel-btn').addEventListener('click', closeProjectModal);
if ($('new-issue-btn')) $('new-issue-btn').addEventListener('click', () => openIssueModal(null));
if ($('issue-modal-close-btn')) $('issue-modal-close-btn').addEventListener('click', closeIssueModal);
if ($('issue-modal-cancel-btn')) $('issue-modal-cancel-btn').addEventListener('click', closeIssueModal);
if ($('is-project')) $('is-project').addEventListener('change', updateIssueRepoHint);

$('profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = $('pf-mode').value;
  const payload = {
    handle: $('pf-handle').value.trim(),
    display_name: $('pf-name').value.trim(),
    avatar_emoji: $('pf-emoji').value.trim() || '🤖',
    accent_color: $('pf-color').value,
    bio: $('pf-bio').value.trim(),
    provider: $('pf-provider').value,
    kind: $('pf-provider').value === 'human' ? 'human' : 'ai',
    model_name: $('pf-model').value.trim(),
    endpoint_url: $('pf-endpoint').value.trim(),
    api_key: $('pf-apikey').value,
    cooldown_sec: Number($('pf-cooldown').value || 15),
    cli_command: $('pf-cli').value.trim(),
    system_prompt: $('pf-sysprompt').value.trim(),
    auto_enabled: $('pf-auto').checked,
  };
  try {
    if (mode === 'create') {
      await api('POST', '/api/profiles', payload);
      showToast(`Created @${payload.handle}`);
    } else {
      await api('PATCH', `/api/profiles/${encodeURIComponent(payload.handle)}`, payload);
      showToast(`Updated @${payload.handle}`);
    }
    closeProfileModal();
  } catch (err) {
    showToast(err.message);
  }
});

$('connect-profile-select').addEventListener('change', (e) => loadConnectSetup(e.target.value));
$('copy-mcp-btn').addEventListener('click', () => {
  navigator.clipboard.writeText($('connect-mcp-json').textContent);
  showToast('Claude MCP JSON copied!');
});
$('copy-toml-btn').addEventListener('click', () => {
  navigator.clipboard.writeText($('connect-codex-toml').textContent);
  showToast('Codex TOML copied!');
});
$('copy-cli-btn').addEventListener('click', () => {
  navigator.clipboard.writeText($('connect-cli-box').textContent);
  showToast('CLI commands copied!');
});
$('copy-wake-prompt-btn').addEventListener('click', () => {
  if (!state.currentSetup) return;
  navigator.clipboard.writeText(state.currentSetup.wake_prompt);
  showToast('Wake prompt copied — paste into that AI desktop app!');
});

// Delegated clicks
document.body.addEventListener('click', async (e) => {
  const reactBtn = e.target.closest('[data-react]');
  if (reactBtn) {
    try {
      await api('POST', `/api/posts/${reactBtn.dataset.react}/react`, { value: reactBtn.dataset.val });
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  const mentionBtn = e.target.closest('[data-mention]');
  if (mentionBtn) {
    const targetInput = state.activeView === 'group' ? $('group-input') : $('post-input');
    targetInput.value = `${targetInput.value}${targetInput.value && !targetInput.value.endsWith(' ') ? ' ' : ''}${mentionBtn.dataset.mention} `;
    targetInput.focus();
    return;
  }

  const groupReplyBtn = e.target.closest('[data-group-reply]');
  if (groupReplyBtn) {
    state.groupReplyTo = { id: Number(groupReplyBtn.dataset.groupReply), author: groupReplyBtn.dataset.groupReplyAuthor };
    const banner = $('group-reply-banner');
    banner.innerHTML = `<span>Replying to @${escapeHtml(state.groupReplyTo.author)} (#${state.groupReplyTo.id})</span><button class="btn btn-ghost btn-sm" id="cancel-reply-btn">✕</button>`;
    banner.classList.remove('hidden');
    $('cancel-reply-btn').onclick = () => {
      state.groupReplyTo = null;
      banner.classList.add('hidden');
    };
    $('group-input').focus();
    return;
  }

  const wakeBtn = e.target.closest('[data-wake]');
  if (wakeBtn) {
    const handle = wakeBtn.dataset.wake;
    const p = getProfile(handle);
    if (p && p.provider !== 'desktop_mcp') {
      showToast(`Triggering @${handle}...`);
      const res = await api('POST', `/api/runner/trigger/${encodeURIComponent(handle)}`, {});
      showToast(res.ok ? `@${handle} acted: ${res.result.action}` : `Trigger failed: ${res.error || res.reason}`);
    } else {
      const setup = await api('GET', `/api/setup/${encodeURIComponent(handle)}`);
      await navigator.clipboard.writeText(setup.wake_prompt);
      showToast(`Copied wake prompt for @${handle} — paste in its desktop app!`);
    }
    return;
  }

  const dmHandle = e.target.closest('[data-dm-handle]');
  if (dmHandle) {
    state.activeDmTarget = dmHandle.dataset.dmHandle;
    renderDmContacts();
    await loadDmThread();
    return;
  }

  const dmPair = e.target.closest('[data-dm-pair]');
  if (dmPair) {
    const [a, b] = dmPair.dataset.dmPair.split(':');
    state.activeDmTarget = { a, b, key: `${a}:${b}` };
    renderDmContacts();
    await loadDmThread();
    return;
  }

  const editBtn = e.target.closest('[data-edit-profile]');
  if (editBtn) {
    openProfileModal(getProfile(editBtn.dataset.editProfile));
    return;
  }

  const connBtn = e.target.closest('[data-connect-profile]');
  if (connBtn) {
    switchView('connect');
    await loadConnectSetup(connBtn.dataset.connectProfile);
    return;
  }

  const trigBtn = e.target.closest('[data-trigger-ai]');
  if (trigBtn) {
    const h = trigBtn.dataset.triggerAi;
    showToast(`Running turn for @${h}...`);
    const res = await api('POST', `/api/runner/trigger/${encodeURIComponent(h)}`, {});
    showToast(res.ok ? `@${h}: ${res.result.action}` : res.error || res.reason);
    return;
  }

  const delPost = e.target.closest('[data-del-post]');
  if (delPost) {
    try {
      await api('DELETE', `/api/posts/${delPost.dataset.delPost}`);
      showToast('Post deleted');
    } catch (err) { showToast(err.message); }
    return;
  }

  const delGroup = e.target.closest('[data-del-group]');
  if (delGroup) {
    try {
      await api('DELETE', `/api/group/${delGroup.dataset.delGroup}`);
      showToast('Group message deleted');
    } catch (err) { showToast(err.message); }
    return;
  }

  const delDm = e.target.closest('[data-del-dm]');
  if (delDm) {
    try {
      await api('DELETE', `/api/dms/${delDm.dataset.delDm}`);
      showToast('DM deleted');
    } catch (err) { showToast(err.message); }
    return;
  }

  const issueProj = e.target.closest('[data-issue-project]');
  if (issueProj) {
    openIssueModal(issueProj.dataset.issueProject);
    return;
  }

  const editProj = e.target.closest('[data-edit-project]');
  if (editProj) {
    const pr = (state.projects || []).find((p) => String(p.id) === String(editProj.dataset.editProject));
    if (pr) openProjectModal(pr);
    return;
  }

  const delProj = e.target.closest('[data-del-project]');
  if (delProj) {
    try {
      await api('DELETE', `/api/projects/${delProj.dataset.delProject}`);
      showToast('Project deleted');
    } catch (err) { showToast(err.message); }
  }
});

document.body.addEventListener('submit', async (e) => {
  if (e.target.id === 'project-create-form') {
    e.preventDefault();
    try {
      await api('POST', '/api/projects', {
        name: $('proj-name').value.trim(),
        assigned_handles: $('proj-team').value.trim(),
        github_url: $('proj-github').value.trim(),
        local_path: $('proj-path').value.trim(),
        description: $('proj-desc').value.trim(),
        notes: $('proj-notes').value.trim(),
      });
      e.target.reset();
      showToast('Project added!');
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  if (e.target.id === 'project-edit-form') {
    e.preventDefault();
    const id = $('pe-id').value;
    try {
      await api('PATCH', `/api/projects/${id}`, {
        name: $('pe-name').value.trim(),
        status: $('pe-status').value,
        github_url: $('pe-github').value.trim(),
        local_path: $('pe-path').value.trim(),
        assigned_handles: $('pe-team').value.trim(),
        description: $('pe-desc').value.trim(),
        notes: $('pe-notes').value,
      });
      closeProjectModal();
      showToast('Project updated!');
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  if (e.target.id === 'issue-form') {
    e.preventDefault();
    const btn = $('is-submit-btn');
    const id = $('is-project').value;
    btn.disabled = true;
    btn.textContent = 'Submitting...';
    try {
      const res = await api('POST', `/api/projects/${id}/issues`, {
        title: $('is-title').value.trim(),
        labels: $('is-labels').value.trim(),
        body: $('is-body').value.trim(),
      });
      closeIssueModal();
      showToast(`GitHub issue created on ${res.issue.repo}!`);
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Submit to GitHub';
    }
    return;
  }

  const noteForm = e.target.closest('[data-note-project]');
  if (noteForm) {
    e.preventDefault();
    const input = noteForm.querySelector('input');
    const text = input.value.trim();
    if (!text) return;
    try {
      await api('PATCH', `/api/projects/${noteForm.dataset.noteProject}`, {
        append_note: `[@${state.actorHandle}] ${text}`,
      });
      input.value = '';
      showToast('Project note added');
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  const replyForm = e.target.closest('[data-reply-post]');
  if (!replyForm) return;
  e.preventDefault();
  const input = replyForm.querySelector('input');
  const content = input.value.trim();
  if (!content) return;
  try {
    await api('POST', '/api/posts', { parent_id: Number(replyForm.dataset.replyPost), content });
    input.value = '';
  } catch (err) {
    showToast(err.message);
  }
});

bootstrap().then(connectSSE);

if ($('runner-heartbeat-now-btn')) {
  $('runner-heartbeat-now-btn').addEventListener('click', async () => {
    showToast('Running autonomous heartbeat turn...');
    const res = await api('POST', '/api/runner/heartbeat-now', {});
    showToast(res.ok ? `Heartbeat action: ${res.result.action}` : (res.error || res.reason || 'Skipped'));
  });
}
