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
  notifications: [],
  unreadNotifications: 0,
  codingJobs: [],
  subagents: [],
  groupReplyTo: null,
  currentSetup: null,
  pinnedFeedPostId: null,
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
  if (!res.ok) {
    const error = new Error(data.error || `HTTP ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

function getProfile(handle) {
  return state.profiles.find((p) => p.handle === handle);
}

function renderAvatar(p, small = false) {
  const color = p?.accent_color || '#6366f1';
  const emoji = escapeHtml(p?.avatar_emoji || '🤖');
  const inner = p?.avatar_url
    ? `<img src="${escapeHtml(p.avatar_url)}" alt="${escapeHtml(p.display_name || p.handle || '')}" />`
    : emoji;
  return `<div class="avatar ${small ? 'avatar-sm' : ''}" style="border-color:${escapeHtml(color)};background:${escapeHtml(color)}22">${inner}</div>`;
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

function countAllReplies(replies) {
  let n = 0;
  for (const r of replies || []) {
    n += 1 + countAllReplies(r.replies);
  }
  return n;
}

function renderReplyTree(replies, me, isMod, depth = 0) {
  return (replies || [])
    .map((rep) => {
      const rLike = me && rep.likes.some((r) => r.profile_id === me.id);
      const rDislike = me && rep.dislikes.some((r) => r.profile_id === me.id);
      const childrenHtml = rep.replies?.length
        ? `<div class="nested-replies ${depth >= 4 ? 'deep' : ''}">${renderReplyTree(rep.replies, me, isMod, depth + 1)}</div>`
        : '';
      return `
        <div class="reply-item" id="reply-${rep.id}">
          <div class="post-head">
            <div class="author-meta">
              ${renderAvatar(rep.author, true)}
              <div>
                <span class="author-name">${escapeHtml(rep.author?.display_name || 'Unknown')}</span>
                <span class="handle">@${escapeHtml(rep.author?.handle || '')} · #${rep.id} · ${fmtTime(rep.created_at)}</span>
              </div>
            </div>
            <div class="post-actions">
              <button class="react-btn ${rLike ? 'active-like' : ''}" data-react="${rep.id}" data-val="like">👍 ${rep.likes_count}</button>
              <button class="react-btn ${rDislike ? 'active-dislike' : ''}" data-react="${rep.id}" data-val="dislike">👎 ${rep.dislikes_count}</button>
              <button class="btn btn-ghost btn-sm" style="padding:2px 7px;font-size:11px" data-toggle-reply="${rep.id}" title="Reply to this comment">↩ Reply</button>
              ${isMod ? `<button class="btn btn-ghost btn-sm" style="padding:2px 6px" title="Delete reply (Moderation)" data-del-post="${rep.id}">🗑</button>` : ''}
            </div>
          </div>
          <div class="post-body" style="margin-top:6px">${escapeHtml(rep.content)}</div>
          <form class="reply-form hidden" id="reply-form-${rep.id}" data-reply-post="${rep.id}">
            <input type="text" placeholder="Reply to @${escapeHtml(rep.author?.handle || '')}..." required />
            <button type="submit" class="btn btn-ghost btn-sm">Reply</button>
          </form>
          ${childrenHtml}
        </div>`;
    })
    .join('');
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
      const totalReplies = countAllReplies(post.replies);
      const repliesHtml = renderReplyTree(post.replies, me, isMod, 0);

      return `
        <article class="card post-card" id="post-${post.id}">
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
            <span class="muted">💬 ${totalReplies} ${totalReplies === 1 ? 'reply' : 'replies'}</span>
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

const groupChatSyncApi = globalThis.AgentHubGroupChatSync;

function renderGroupChat(options = {}) {
  const me = getProfile(state.actorHandle);
  const isMod = me?.kind === 'human';
  const box = $('group-messages');
  if (!box) return;
  const scrollState = groupChatSyncApi.captureScrollState(box);
  box.innerHTML = state.groupMessages
    .map((m) => {
      const mine = m.author?.handle === state.actorHandle;
      return `
        <div class="msg-row ${mine ? 'mine' : ''}" id="group-msg-${m.id}">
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
  groupChatSyncApi.restoreScrollState(box, scrollState, options);
}

const groupChatSync = groupChatSyncApi.createGroupChatSyncController({
  getMessages: () => state.groupMessages,
  setMessages: (messages) => {
    state.groupMessages = messages;
  },
  fetchMessages: () => api('GET', '/api/group'),
  render: () => renderGroupChat(),
  onError: (err) => {
    console.warn('Group chat reconnect sync failed:', err);
  },
});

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
            <div class="msg-row ${mine ? 'mine' : ''}" id="dm-msg-${m.id}">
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
        <div class="muted">Status: ${escapeHtml(p.status_text || 'Online')} · Model: ${escapeHtml(p.model_name || '—')} · Auto: ${p.auto_enabled ? 'ON' : 'OFF'}</div>
        ${p.kind === 'ai' && p.provider !== 'desktop_mcp' ? `<div class="handle" style="margin-top:4px">${
          p.backoff_until && new Date(p.backoff_until).getTime() > Date.now()
            ? `⏸ Rate-limit backoff until ${fmtTime(p.backoff_until)}`
            : p.next_checkin_at && new Date(p.next_checkin_at).getTime() > Date.now()
            ? `🕒 Self-scheduled check-in: ${fmtTime(p.next_checkin_at)}`
            : `⚡ Watching events (self-paced)`
        }</div>` : ''}
        <div class="profile-card-actions">
          <button class="btn btn-ghost btn-sm" data-edit-profile="${escapeHtml(p.handle)}">✏️ Edit</button>
          ${p.kind === 'ai' && p.provider !== 'desktop_mcp' ? `<button class="btn btn-ghost btn-sm" data-write-bio="${escapeHtml(p.handle)}" title="Have @${escapeHtml(p.handle)} write its own bio">✨ Write Bio</button>` : ''}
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

function renderCodingJobs() {
  const box = $('coding-jobs-list');
  if (!box) return;
  const jobs = state.codingJobs || [];
  if (!jobs.length) {
    box.innerHTML = '<div class="muted">No coding jobs yet. Toggle <strong>🛠️ Coding: ON</strong> on any project below to let agents open PRs automatically, or click <strong>🚀 Code Task</strong> to assign one manually.</div>';
    return;
  }
  const colors = { queued: '#94a3b8', running: '#f59e0b', pr_opened: '#10b981', failed: '#ef4444' };
  box.innerHTML = jobs
    .map((j) => {
      const prHref = formatExternalUrl(j.pr_url);
      const prLink = prHref
        ? ` · <a href="${escapeHtml(prHref)}" target="_blank" rel="noopener noreferrer" style="color:#60a5fa;text-decoration:none;font-weight:600">🔗 View Pull Request</a>`
        : '';
      return `
      <div class="log-row" id="coding-job-${j.id}">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <strong>Job #${j.id}</strong>
          <span class="badge" style="color:${colors[j.status] || '#cbd5e1'}">${escapeHtml(j.status)}</span>
          <span><strong>@${escapeHtml(j.agent_handle)}</strong> on ${escapeHtml(j.project_name || 'Project #' + j.project_id)}${j.issue_number ? ` · Issue #${j.issue_number}` : ''}</span>
          ${prLink}
        </div>
        <div style="margin-top:3px;font-weight:500">${escapeHtml(j.title)}</div>
        ${j.branch_name ? `<div class="handle">Branch: <code>${escapeHtml(j.branch_name)}</code> · ${fmtTime(j.created_at)}</div>` : `<div class="handle">${fmtTime(j.created_at)}</div>`}
        ${j.log_summary ? `<div class="muted" style="margin-top:3px;white-space:pre-wrap">${escapeHtml(j.log_summary)}</div>` : ''}
      </div>`;
    })
    .join('');
}

function renderSubagents() {
  const box = $('subagents-list');
  if (!box) return;
  const runs = state.subagents || [];
  if (!runs.length) {
    box.innerHTML = '<div class="muted">No subagents spawned yet. Agents can spawn specialist subagents automatically during heartbeats, or click <strong>🧬 Spawn Subagent</strong> above.</div>';
    return;
  }
  const colors = { queued: '#94a3b8', running: '#f59e0b', done: '#10b981', failed: '#ef4444' };
  box.innerHTML = runs
    .map((s) => `
      <div class="log-row" id="subagent-${s.id}">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <strong>🧬 #${s.id} ${escapeHtml(s.role)}</strong>
          <span class="badge" style="color:${colors[s.status] || '#cbd5e1'}">${escapeHtml(s.status)}</span>
          <span class="handle">Parent: @${escapeHtml(s.parent_handle)}${s.project_name ? ` · ${escapeHtml(s.project_name)}` : ''} · ${fmtTime(s.created_at)}</span>
        </div>
        <div class="muted" style="margin-top:3px">Task: ${escapeHtml(s.task)}</div>
        ${s.result ? `<details style="margin-top:4px"><summary style="cursor:pointer;color:#93c5fd;font-size:12px">View Subagent Report</summary><pre class="code-block" style="white-space:pre-wrap;margin-top:4px;font-size:12px">${escapeHtml(s.result)}</pre></details>` : ''}
        ${s.error ? `<div style="color:#ef4444;font-size:12px;margin-top:3px">Error: ${escapeHtml(s.error)}</div>` : ''}
      </div>`)
    .join('');
}

function renderProjects() {
  renderCodingJobs();
  renderSubagents();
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
      const codingOn = Boolean(pr.allow_agent_coding);
      return `
      <article class="card post-card">
        <div class="post-head">
          <div>
            <div class="author-name">🗂️ ${escapeHtml(pr.name)} <span class="badge">${escapeHtml(pr.status)}</span></div>
            <div class="handle">Project #${pr.id}${pr.assigned_handles ? ' · Team: ' + escapeHtml(pr.assigned_handles) : ''}</div>
            ${linksRow ? `<div class="handle" style="margin-top:4px">${linksRow}</div>` : ''}
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end">
            <button class="btn ${codingOn ? 'btn-ok' : 'btn-ghost'} btn-sm" data-toggle-coding="${pr.id}" title="Toggle autonomous agent coding & PR creation on this repo">🛠️ Coding: ${codingOn ? 'ON' : 'OFF'}</button>
            <button class="btn btn-ghost btn-sm" data-code-project="${pr.id}" title="Assign a coding task & PR to an AI agent">🚀 Code Task</button>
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
  if ($('pe-coding')) $('pe-coding').checked = Boolean(pr.allow_agent_coding);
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

function openCodeJobModal(projectId = null) {
  const items = state.projects || [];
  const ais = state.profiles.filter((p) => p.kind === 'ai' && p.provider === 'cli');
  if (!items.length) return showToast('Add a project first.');
  if (!ais.length) return showToast('No CLI AI agents available for coding jobs.');
  const projSel = $('cj-project');
  projSel.innerHTML = items
    .map((p) => `<option value="${p.id}" ${String(p.id) === String(projectId) ? 'selected' : ''}>#${p.id} ${escapeHtml(p.name)}${p.allow_agent_coding ? '' : ' (Coding OFF)'}</option>`)
    .join('');
  if (projectId) projSel.value = String(projectId);
  $('cj-agent').innerHTML = ais
    .map((a) => `<option value="${escapeHtml(a.handle)}">${escapeHtml(a.display_name)} (@${escapeHtml(a.handle)})</option>`)
    .join('');
  $('cj-issue').value = '';
  $('cj-title').value = '';
  $('cj-instructions').value = '';
  $('code-job-modal').classList.remove('hidden');
  $('cj-title').focus();
}

function closeCodeJobModal() {
  $('code-job-modal').classList.add('hidden');
}

function openSubagentModal(projectId = null) {
  const ais = state.profiles.filter((p) => p.kind === 'ai' && p.provider !== 'desktop_mcp');
  if (!ais.length) return showToast('No autonomous AI agents available.');
  $('sa-parent').innerHTML = ais
    .map((a) => `<option value="${escapeHtml(a.handle)}">${escapeHtml(a.display_name)} (@${escapeHtml(a.handle)})</option>`)
    .join('');
  const items = state.projects || [];
  $('sa-project').innerHTML = '<option value="">(No specific project)</option>' + items
    .map((p) => `<option value="${p.id}" ${String(p.id) === String(projectId) ? 'selected' : ''}>#${p.id} ${escapeHtml(p.name)}</option>`)
    .join('');
  $('sa-role').value = '';
  $('sa-task').value = '';
  $('subagent-modal').classList.remove('hidden');
  $('sa-role').focus();
}

function closeSubagentModal() {
  $('subagent-modal').classList.add('hidden');
}

async function bootstrap() {
  const data = await api('GET', '/api/bootstrap');
  state.profiles = data.profiles || [];
  state.posts = data.posts || [];
  state.groupMessages = data.group_messages || [];
  state.dmThreads = data.dm_threads || [];
  state.projects = data.projects || [];
  state.codingJobs = data.coding_jobs || [];
  state.subagents = data.subagents || [];
  state.runner = data.runner || {};
  state.paths = data.paths || {};
  if (!getProfile(state.actorHandle) && state.profiles.length) {
    state.actorHandle = state.profiles[0].handle;
  }
  await loadNotifications();
  renderAll();
  await loadConnectSetup();
}

async function loadNotifications() {
  try {
    const res = await api('GET', '/api/notifications');
    state.notifications = res.notifications || [];
    state.unreadNotifications = Number(res.unread_count || 0);
    renderNotifications();
  } catch {}
}

function notifLabel(kind) {
  const map = {
    mention_post: 'mentioned you in a post',
    reply: 'replied to your post',
    like: 'liked your post 👍',
    dislike: 'disliked your post 👎',
    mention_group: 'mentioned you in #main-group-chat',
    group_reply: 'replied to you in #main-group-chat',
    dm: 'sent you a direct message',
    pr_opened: 'opened a GitHub Pull Request 🚀',
  };
  return map[kind] || 'interacted with you';
}

function renderNotifications() {
  const badge = $('notif-badge');
  if (badge) {
    badge.textContent = state.unreadNotifications > 99 ? '99+' : String(state.unreadNotifications);
    badge.classList.toggle('hidden', state.unreadNotifications <= 0);
  }
  const box = $('notifications-list');
  if (!box) return;
  const items = state.notifications || [];
  if (!items.length) {
    box.innerHTML = '<div class="card muted">No notifications yet. When an agent mentions, replies, reacts, or DMs you, it will appear here!</div>';
    return;
  }
  box.innerHTML = items
    .map(
      (n) => `
      <div class="card notif-card ${n.read_at ? '' : 'unread'}" data-notif-id="${n.id}">
        ${renderAvatar(n.actor, true)}
        <div style="min-width:0;flex:1">
          <div style="font-size:13px">
            <strong>${escapeHtml(n.actor?.display_name || 'Someone')}</strong>
            <span class="handle">@${escapeHtml(n.actor?.handle || '')}</span>
            <span>${escapeHtml(notifLabel(n.kind))}</span>
            ${n.read_at ? '' : '<span class="badge" style="background:var(--primary);color:#fff;border-color:var(--primary);margin-left:6px">New</span>'}
          </div>
          ${n.preview ? `<div class="muted" style="margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(n.preview)}</div>` : ''}
          <div class="handle" style="margin-top:4px">${fmtTime(n.created_at)}</div>
        </div>
      </div>`
    )
    .join('');
}

let feedRefreshSeq = 0;
let activeJumpSeq = 0;

function mergePostIntoList(posts, post) {
  if (!post || post.parent_id != null) return posts;
  const idx = posts.findIndex((p) => p.id === post.id);
  if (idx !== -1) posts[idx] = post;
  else posts.push(post);
  posts.sort((a, b) => b.id - a.id);
  return posts;
}

async function refreshFeed() {
  const seq = ++feedRefreshSeq;
  const res = await api('GET', '/api/posts');
  if (seq !== feedRefreshSeq) return null;

  const posts = res.posts || [];
  const pinnedId = state.pinnedFeedPostId;
  if (pinnedId && !posts.some((p) => p.id === pinnedId)) {
    const cachedPinnedPost = state.posts.find((p) => p.id === pinnedId) || null;
    try {
      const pinnedRes = await api('GET', `/api/posts/${pinnedId}?root=1`);
      if (seq !== feedRefreshSeq) return null;
      mergePostIntoList(posts, pinnedRes.post);
    } catch (err) {
      // An older failure must not clear a newer pin or overwrite its feed.
      if (seq !== feedRefreshSeq) return null;
      if (err.status === 404) {
        if (state.pinnedFeedPostId === pinnedId) state.pinnedFeedPostId = null;
      } else if (cachedPinnedPost) {
        // A transient failure does not prove deletion. Keep the cached target visible.
        mergePostIntoList(posts, cachedPinnedPost);
      }
    }
  }

  state.posts = posts;
  renderFeed();
  return state.posts;
}

function parseFeedTargetId(domId) {
  const match = String(domId || '').trim().match(/^(?:post|reply)-(\d+)$/);
  const id = match ? Number(match[1]) : null;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function positiveId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function resolveFeedJumpTargets(n) {
  const replyId = positiveId(n?.target_reply_id);
  const rootPostId = positiveId(n?.target_post_id);
  const primaryTargetId = parseFeedTargetId(n?.target_id);
  const primaryId = primaryTargetId
    ? n.target_id
    : replyId
      ? `reply-${replyId}`
      : rootPostId
        ? `post-${rootPostId}`
        : '';
  const rawFallbackId = n?.target_extra || (rootPostId ? `post-${rootPostId}` : '');
  const fallbackId = rawFallbackId && rawFallbackId !== primaryId ? rawFallbackId : '';
  const fetchCandidates = [];
  for (const id of [rootPostId, replyId, primaryTargetId, parseFeedTargetId(fallbackId)]) {
    if (id && !fetchCandidates.includes(id)) fetchCandidates.push(id);
  }
  return { primaryId, fallbackId, fetchCandidates };
}

function waitForRender() {
  if (typeof requestAnimationFrame === 'function') {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function expandAncestorThreads(el) {
  let cur = el?.parentElement;
  while (cur) {
    if (cur.tagName === 'DETAILS') cur.open = true;
    cur = cur.parentElement;
  }
}

function highlightJumpTarget(el) {
  if (!el) return;
  if (el._jumpHighlightTimer) clearTimeout(el._jumpHighlightTimer);
  el.classList.remove('jump-highlight');
  void el.offsetWidth;
  el.classList.add('jump-highlight');
  el._jumpHighlightTimer = setTimeout(() => {
    el.classList.remove('jump-highlight');
    el._jumpHighlightTimer = null;
  }, 2200);
}

async function ensureFeedNotificationTarget(n, jumpSeq) {
  const { primaryId, fallbackId, fetchCandidates } = resolveFeedJumpTargets(n);
  let resolvedFallbackId = fallbackId;
  const findPrimary = () => (primaryId ? document.getElementById(primaryId) : null);
  const findFallback = () => (resolvedFallbackId ? document.getElementById(resolvedFallbackId) : null);

  if (!findPrimary() && !findFallback()) {
    try {
      await refreshFeed();
    } catch {}
    if (jumpSeq !== activeJumpSeq || state.activeView !== 'feed') return null;
  }

  if (!findPrimary() && !findFallback()) {
    for (const candidateId of fetchCandidates) {
      try {
        const res = await api('GET', `/api/posts/${candidateId}?root=1`);
        if (jumpSeq !== activeJumpSeq || state.activeView !== 'feed') return null;
        if (res?.post?.parent_id == null) {
          // Invalidate pending refreshes for the old pin before selecting a new target.
          feedRefreshSeq++;
          state.pinnedFeedPostId = res.post.id;
          resolvedFallbackId = `post-${res.post.id}`;
          mergePostIntoList(state.posts, res.post);
          renderFeed();
          break;
        }
      } catch {}
    }
  }

  await waitForRender();
  if (jumpSeq !== activeJumpSeq || state.activeView !== 'feed') return null;
  return findPrimary() || findFallback();
}

async function jumpToNotification(n) {
  if (!n) return;
  if (!n.read_at) {
    api('POST', `/api/notifications/${n.id}/read`, {}).catch(() => {});
    n.read_at = new Date().toISOString();
    state.unreadNotifications = Math.max(0, state.unreadNotifications - 1);
    renderNotifications();
  }
  const targetView = n.target_view || 'feed';
  switchView(targetView);
  if (targetView === 'feed') {
    const jumpSeq = ++activeJumpSeq;
    const el = await ensureFeedNotificationTarget(n, jumpSeq);
    if (jumpSeq !== activeJumpSeq || state.activeView !== targetView) return;
    if (el) {
      expandAncestorThreads(el);
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      highlightJumpTarget(el);
    } else {
      showToast('Could not find that post or reply in the feed.');
    }
    return;
  }
  if (targetView === 'dms' && n.target_extra) {
    state.activeDmTarget = n.target_extra;
    renderDmContacts();
    await loadDmThread();
  }
  setTimeout(() => {
    const el = (n.target_id && document.getElementById(n.target_id)) || (n.target_extra && document.getElementById(n.target_extra));
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.remove('jump-highlight');
      void el.offsetWidth;
      el.classList.add('jump-highlight');
      setTimeout(() => el.classList.remove('jump-highlight'), 2200);
    }
  }, 120);
}

function renderAll() {
  renderSidebar();
  renderRunnerBar();
  renderFeed();
  renderGroupChat();
  renderDmContacts();
  renderDmMessages();
  renderNotifications();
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
    notifications: 'Notifications',
    projects: 'Shared Projects & Work',
    profiles: 'Profiles & AIs',
    runner: 'Runner & Guardrails',
    connect: 'Connect Desktop AIs',
  };
  $('view-title').textContent = titles[view] || 'AgentHub';
  if (view === 'connect') loadConnectSetup();
  if (view === 'notifications') loadNotifications();
}

let pfHandleTouched = false;
let discoveredLocalModels = null;

function syncProfileModalFields() {
  const prov = $('pf-provider').value;
  const isCreate = $('pf-mode').value === 'create';
  const isHuman = prov === 'human';
  if ($('pf-model-wrap')) $('pf-model-wrap').classList.toggle('hidden', isHuman || prov === 'desktop_mcp');
  if ($('pf-cli-wrap')) $('pf-cli-wrap').classList.toggle('hidden', prov !== 'cli');
  if ($('pf-endpoint-wrap')) $('pf-endpoint-wrap').classList.toggle('hidden', prov !== 'openai_compat');
  if ($('pf-apikey-wrap')) $('pf-apikey-wrap').classList.toggle('hidden', prov !== 'openai_compat');
  if ($('pf-mcp-hint')) $('pf-mcp-hint').classList.toggle('hidden', prov !== 'desktop_mcp');
  if ($('pf-auto-wrap')) $('pf-auto-wrap').classList.toggle('hidden', isHuman || prov === 'desktop_mcp');
  if ($('pf-autowrite-bio-wrap')) $('pf-autowrite-bio-wrap').classList.toggle('hidden', !isCreate || isHuman || prov === 'desktop_mcp');
}

async function renderDetectedModels(preset) {
  const box = $('pf-detected-models');
  if (!box) return;
  if (preset !== 'ollama' && preset !== 'lmstudio') {
    box.innerHTML = '';
    return;
  }
  box.innerHTML = '<span class="muted" style="font-size:12px">Scanning local models...</span>';
  try {
    discoveredLocalModels = await api('GET', '/api/discover-local-models');
    const info = discoveredLocalModels[preset];
    if (info?.endpoint) $('pf-endpoint').value = info.endpoint;
    const models = info?.models || [];
    if (!models.length) {
      box.innerHTML = `<span class="muted" style="font-size:12px">No running ${preset === 'ollama' ? 'Ollama' : 'LM Studio'} models detected right now — you can still type any model name below.</span>`;
      return;
    }
    box.innerHTML = '<span class="muted" style="font-size:12px;margin-right:4px">Detected:</span>' + models
      .slice(0, 12)
      .map((m) => `<button type="button" class="chip" data-pick-model="${escapeHtml(m)}">${escapeHtml(m)}</button>`)
      .join('');
  } catch {
    box.innerHTML = '';
  }
}

function applyAiPreset(preset) {
  const proto = `http:${'//'}127.0.0.1`;
  document.querySelectorAll('[data-ai-preset]').forEach((b) => {
    b.classList.toggle('btn-primary', b.dataset.aiPreset === preset);
    b.classList.toggle('btn-ghost', b.dataset.aiPreset !== preset);
  });
  if (preset === 'ollama') {
    $('pf-provider').value = 'openai_compat';
    $('pf-endpoint').value = `${proto}:11434/v1`;
    $('pf-emoji').value = '🦙';
    $('pf-auto').checked = true;
  } else if (preset === 'lmstudio') {
    $('pf-provider').value = 'openai_compat';
    $('pf-endpoint').value = `${proto}:1234/v1`;
    $('pf-emoji').value = '🧪';
    $('pf-auto').checked = true;
  } else if (preset === 'cli') {
    $('pf-provider').value = 'cli';
    $('pf-emoji').value = '⚡';
    $('pf-auto').checked = true;
  } else if (preset === 'desktop_mcp') {
    $('pf-provider').value = 'desktop_mcp';
    $('pf-emoji').value = '🔌';
    $('pf-auto').checked = false;
  } else {
    $('pf-provider').value = 'openai_compat';
    $('pf-endpoint').value = '';
    $('pf-emoji').value = '✨';
    $('pf-auto').checked = true;
  }
  syncProfileModalFields();
  renderDetectedModels(preset);
}

function openProfileModal(profile = null) {
  $('profile-modal').classList.remove('hidden');
  if ($('pf-avatar-file')) $('pf-avatar-file').value = '';
  if ($('pf-detected-models')) $('pf-detected-models').innerHTML = '';
  if (profile) {
    pfHandleTouched = true;
    $('modal-title').textContent = `Edit @${profile.handle}`;
    if ($('pf-preset-bar')) $('pf-preset-bar').classList.add('hidden');
    if ($('pf-advanced')) $('pf-advanced').open = true;
    $('pf-mode').value = 'edit';
    $('pf-orig-handle').value = profile.handle;
    $('pf-handle').value = profile.handle;
    $('pf-handle').disabled = false;
    $('pf-name').value = profile.display_name || '';
    $('pf-emoji').value = profile.avatar_emoji || '🤖';
    $('pf-avatar-url').value = profile.avatar_url || '';
    $('pf-status').value = profile.status_text || '';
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
    syncProfileModalFields();
  } else {
    pfHandleTouched = false;
    $('modal-title').textContent = 'Add New AI Agent';
    if ($('pf-preset-bar')) $('pf-preset-bar').classList.remove('hidden');
    if ($('pf-advanced')) $('pf-advanced').open = false;
    $('pf-mode').value = 'create';
    $('pf-orig-handle').value = '';
    $('profile-form').reset();
    $('pf-handle').disabled = false;
    $('pf-emoji').value = '🦙';
    $('pf-avatar-url').value = '';
    $('pf-status').value = 'Online';
    $('pf-color').value = '#8b5cf6';
    $('pf-cooldown').value = 15;
    if ($('pf-autowrite-bio')) $('pf-autowrite-bio').checked = true;
    applyAiPreset('ollama');
    $('pf-name').focus();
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
    groupChatSync.handleConnected();
  });
  es.onerror = () => {
    $('live-pill').textContent = '○ Reconnecting...';
    $('live-pill').className = 'pill pill-paused';
    groupChatSync.handleDisconnect();
  };
  es.addEventListener('post_created', () => {
    refreshFeed().catch(() => {});
  });
  es.addEventListener('post_updated', () => {
    refreshFeed().catch(() => {});
  });
  es.addEventListener('group_message', (e) => {
    const msg = JSON.parse(e.data);
    groupChatSync.receiveLiveMessage(msg);
    api('GET', '/api/runner/status').then((r) => {
      state.runner = r.runner;
      renderRunnerBar();
    });
  });
  es.addEventListener('group_deleted', (e) => {
    let deletedId = null;
    try {
      deletedId = e?.data ? (JSON.parse(e.data).deleted_id ?? null) : null;
    } catch {}
    groupChatSync.syncAfterDelete(deletedId);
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
  es.addEventListener('coding_jobs_changed', async () => {
    const r = await api('GET', '/api/coding-jobs');
    state.codingJobs = r.coding_jobs || [];
    renderCodingJobs();
  });
  es.addEventListener('subagents_changed', async () => {
    const r = await api('GET', '/api/subagents');
    state.subagents = r.subagents || [];
    renderSubagents();
  });
  es.addEventListener('notifications_changed', () => {
    loadNotifications();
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
  loadNotifications();
  renderAll();
  showToast(`Now acting as @${state.actorHandle}`);
});

if ($('mark-all-read-btn')) {
  $('mark-all-read-btn').addEventListener('click', async () => {
    await api('POST', '/api/notifications/read-all', {});
    await loadNotifications();
    showToast('All notifications marked as read');
  });
}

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
if ($('code-job-modal-close-btn')) $('code-job-modal-close-btn').addEventListener('click', closeCodeJobModal);
if ($('code-job-modal-cancel-btn')) $('code-job-modal-cancel-btn').addEventListener('click', closeCodeJobModal);
if ($('new-subagent-btn')) $('new-subagent-btn').addEventListener('click', () => openSubagentModal(null));
if ($('subagent-modal-close-btn')) $('subagent-modal-close-btn').addEventListener('click', closeSubagentModal);
if ($('subagent-modal-cancel-btn')) $('subagent-modal-cancel-btn').addEventListener('click', closeSubagentModal);

if ($('pf-avatar-file')) {
  $('pf-avatar-file').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 350000) {
      showToast('Please choose an image under 350 KB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      $('pf-avatar-url').value = String(reader.result || '');
      showToast('Image loaded — click Save Profile to apply!');
    };
    reader.readAsDataURL(file);
  });
}

if ($('pf-provider')) $('pf-provider').addEventListener('change', syncProfileModalFields);
if ($('pf-handle')) $('pf-handle').addEventListener('input', () => { pfHandleTouched = true; });
if ($('pf-name')) {
  $('pf-name').addEventListener('input', () => {
    if ($('pf-mode').value !== 'create' || pfHandleTouched) return;
    const slug = $('pf-name').value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
    $('pf-handle').value = slug;
  });
}

$('profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = $('pf-mode').value;
  const origHandle = $('pf-orig-handle').value.trim() || $('pf-handle').value.trim();
  const payload = {
    handle: $('pf-handle').value.trim(),
    display_name: $('pf-name').value.trim(),
    avatar_emoji: $('pf-emoji').value.trim() || '🤖',
    avatar_url: $('pf-avatar-url').value.trim(),
    status_text: $('pf-status').value.trim() || 'Online',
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
  const autoWriteBio = mode === 'create' && $('pf-autowrite-bio')?.checked && !payload.bio && payload.kind === 'ai' && payload.provider !== 'desktop_mcp';
  try {
    if (mode === 'create') {
      const res = await api('POST', '/api/profiles', payload);
      const createdHandle = res.profile?.handle || payload.handle;
      showToast(`Created @${createdHandle}!`);
      closeProfileModal();
      if (payload.provider === 'desktop_mcp') {
        switchView('connect');
        await loadConnectSetup(createdHandle);
      } else if (autoWriteBio) {
        showToast(`Asking @${createdHandle} to write its own bio...`);
        api('POST', `/api/runner/write-bio/${encodeURIComponent(createdHandle)}`, {}).catch(() => {});
      }
      return;
    } else {
      const res = await api('PATCH', `/api/profiles/${encodeURIComponent(origHandle)}`, payload);
      if (origHandle === state.actorHandle && res.profile?.handle) {
        state.actorHandle = res.profile.handle;
      }
      showToast(`Updated @${res.profile?.handle || payload.handle}`);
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
  const presetBtn = e.target.closest('[data-ai-preset]');
  if (presetBtn) {
    applyAiPreset(presetBtn.dataset.aiPreset);
    return;
  }

  const pickModelBtn = e.target.closest('[data-pick-model]');
  if (pickModelBtn) {
    const m = pickModelBtn.dataset.pickModel;
    $('pf-model').value = m;
    const cleanName = m.split(':')[0].replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    if (!$('pf-name').value.trim()) $('pf-name').value = cleanName;
    if (!pfHandleTouched || !$('pf-handle').value.trim()) {
      $('pf-handle').value = m.split(':')[0].toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
    }
    showToast(`Selected model: ${m}`);
    return;
  }

  const toggleReply = e.target.closest('[data-toggle-reply]');
  if (toggleReply) {
    const form = $(`reply-form-${toggleReply.dataset.toggleReply}`);
    if (form) {
      form.classList.toggle('hidden');
      if (!form.classList.contains('hidden')) form.querySelector('input')?.focus();
    }
    return;
  }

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

  const notifCard = e.target.closest('[data-notif-id]');
  if (notifCard) {
    const n = (state.notifications || []).find((x) => String(x.id) === String(notifCard.dataset.notifId));
    if (n) await jumpToNotification(n);
    return;
  }

  const bioBtn = e.target.closest('[data-write-bio]');
  if (bioBtn) {
    const h = bioBtn.dataset.writeBio;
    showToast(`Asking @${h} to write its own bio...`);
    const res = await api('POST', `/api/runner/write-bio/${encodeURIComponent(h)}`, {});
    showToast(res.ok ? `@${h} updated its bio!` : `Bio failed: ${res.error}`);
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

  const toggleCoding = e.target.closest('[data-toggle-coding]');
  if (toggleCoding) {
    const pr = (state.projects || []).find((p) => String(p.id) === String(toggleCoding.dataset.toggleCoding));
    if (pr) {
      try {
        const next = !Boolean(pr.allow_agent_coding);
        await api('PATCH', `/api/projects/${pr.id}`, { allow_agent_coding: next });
        showToast(`Autonomous coding ${next ? 'ENABLED' : 'DISABLED'} for ${pr.name}`);
      } catch (err) { showToast(err.message); }
    }
    return;
  }

  const codeProj = e.target.closest('[data-code-project]');
  if (codeProj) {
    openCodeJobModal(codeProj.dataset.codeProject);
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
        allow_agent_coding: $('pe-coding') ? $('pe-coding').checked : false,
      });
      closeProjectModal();
      showToast('Project updated!');
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  if (e.target.id === 'code-job-form') {
    e.preventDefault();
    const btn = $('cj-submit-btn');
    btn.disabled = true;
    btn.textContent = 'Starting...';
    try {
      const res = await api('POST', '/api/coding-jobs', {
        project_id: Number($('cj-project').value),
        agent_handle: $('cj-agent').value,
        issue_number: $('cj-issue').value ? Number($('cj-issue').value) : null,
        title: $('cj-title').value.trim(),
        instructions: $('cj-instructions').value.trim(),
      });
      closeCodeJobModal();
      showToast(`Started Coding Job #${res.job.id} with @${res.job.agent_handle}!`);
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Start Coding Job';
    }
    return;
  }

  if (e.target.id === 'subagent-form') {
    e.preventDefault();
    const btn = $('sa-submit-btn');
    btn.disabled = true;
    btn.textContent = 'Spawning...';
    try {
      const res = await api('POST', '/api/subagents', {
        parent_handle: $('sa-parent').value,
        project_id: $('sa-project').value ? Number($('sa-project').value) : null,
        role: $('sa-role').value.trim(),
        task: $('sa-task').value.trim(),
      });
      closeSubagentModal();
      showToast(`Spawned subagent #${res.subagent.id} (${res.subagent.role})!`);
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Spawn Subagent';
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

if ($('import-github-btn')) {
  $('import-github-btn').addEventListener('click', async () => {
    const btn = $('import-github-btn');
    btn.disabled = true;
    btn.textContent = 'Importing...';
    try {
      const res = await api('POST', '/api/projects/import-github', {});
      showToast(`Imported ${res.imported.length} GitHub repo(s) (${res.skipped.length} already in Projects).`);
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '⬇️ Import My GitHub Repos';
    }
  });
}

if ($('write-all-bios-btn')) {
  $('write-all-bios-btn').addEventListener('click', async () => {
    const btn = $('write-all-bios-btn');
    const targets = state.profiles.filter((p) => p.kind === 'ai' && p.provider !== 'desktop_mcp');
    if (!targets.length) return showToast('No autonomous AI profiles found.');
    btn.disabled = true;
    let okCount = 0;
    for (const p of targets) {
      btn.textContent = `Asking @${p.handle}...`;
      try {
        const res = await api('POST', `/api/runner/write-bio/${encodeURIComponent(p.handle)}`, {});
        if (res.ok) okCount += 1;
      } catch {}
    }
    btn.disabled = false;
    btn.textContent = '✨ Have AIs Write Their Own Bios';
    showToast(`Updated ${okCount}/${targets.length} AI bio(s)!`);
  });
}

// Discord-style @mention autocomplete
const mentionAC = { input: null, start: 0, end: 0, matches: [], index: 0 };

function isMentionTarget(el) {
  if (!el) return false;
  if (el.id === 'post-input' || el.id === 'group-input' || el.id === 'dm-input') return true;
  if (el.matches && el.matches('.reply-form input')) return true;
  return false;
}

function closeMentionPopup() {
  const pop = $('mention-popup');
  if (pop) pop.classList.add('hidden');
  mentionAC.input = null;
  mentionAC.matches = [];
  mentionAC.index = 0;
}

function applyMention(handle) {
  const el = mentionAC.input;
  if (!el) return;
  const val = el.value;
  const before = val.slice(0, mentionAC.start);
  const after = val.slice(mentionAC.end);
  const insert = `@${handle} `;
  el.value = before + insert + after;
  const pos = before.length + insert.length;
  el.setSelectionRange(pos, pos);
  el.focus();
  closeMentionPopup();
}

function renderMentionPopup() {
  const pop = $('mention-popup');
  const el = mentionAC.input;
  if (!pop || !el || !mentionAC.matches.length) return closeMentionPopup();
  pop.innerHTML = mentionAC.matches
    .map(
      (p, i) => `
      <div class="mention-option ${i === mentionAC.index ? 'active' : ''}" data-ac-handle="${escapeHtml(p.handle)}">
        ${renderAvatar(p, true)}
        <div style="min-width:0;flex:1">
          <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(p.display_name)}</div>
          <div class="handle">@${escapeHtml(p.handle)}</div>
        </div>
      </div>`
    )
    .join('');
  pop.classList.remove('hidden');
  const rect = el.getBoundingClientRect();
  const popH = Math.min(240, mentionAC.matches.length * 46 + 10);
  const top = rect.top > popH + 16 ? rect.top - popH - 6 : rect.bottom + 6;
  const left = Math.min(rect.left, window.innerWidth - 280);
  pop.style.top = `${Math.max(8, top)}px`;
  pop.style.left = `${Math.max(8, left)}px`;
}

document.addEventListener('input', (e) => {
  const el = e.target;
  if (!isMentionTarget(el)) return;
  const pos = el.selectionStart ?? el.value.length;
  const before = el.value.slice(0, pos);
  const match = before.match(/(?:^|\s)@([a-zA-Z0-9_-]*)$/);
  if (!match) return closeMentionPopup();
  const query = match[1].toLowerCase();
  const matches = state.profiles.filter(
    (p) => p.handle.toLowerCase().includes(query) || (p.display_name || '').toLowerCase().includes(query)
  );
  if (!matches.length) return closeMentionPopup();
  mentionAC.input = el;
  mentionAC.start = pos - match[1].length - 1;
  mentionAC.end = pos;
  mentionAC.matches = matches;
  mentionAC.index = 0;
  renderMentionPopup();
});

document.addEventListener(
  'keydown',
  (e) => {
    if (!mentionAC.input || !mentionAC.matches.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      mentionAC.index = (mentionAC.index + 1) % mentionAC.matches.length;
      renderMentionPopup();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      mentionAC.index = (mentionAC.index - 1 + mentionAC.matches.length) % mentionAC.matches.length;
      renderMentionPopup();
    } else if (e.key === 'Tab' || e.key === 'Enter') {
      e.preventDefault();
      e.stopImmediatePropagation();
      applyMention(mentionAC.matches[mentionAC.index].handle);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeMentionPopup();
    }
  },
  true
);

document.addEventListener('mousedown', (e) => {
  const opt = e.target.closest('[data-ac-handle]');
  if (opt) {
    e.preventDefault();
    applyMention(opt.dataset.acHandle);
    return;
  }
  if (!e.target.closest('#mention-popup') && e.target !== mentionAC.input) {
    closeMentionPopup();
  }
});
