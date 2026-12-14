/* Durable per-tab/per-conversation orchestration. */
export const conversationKey = url => { const u = new URL(url); return u.origin + u.pathname.replace(/\/$/, '') + u.search; };
export function isAiUrl(url) {
  try { const u = new URL(url); return u.protocol === 'https:' && ['chatgpt.com', 'gemini.google.com', 'chat.openai.com', 'claude.ai'].includes(u.hostname); } catch { return false; }
}
export async function digest(text) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), b => b.toString(16).padStart(2, '0')).join('');
}
export class Coordinator {
  constructor(api) { this.api = api; this.tail = Promise.resolve(); this.active = new Map(); this.contextTail = Promise.resolve(); this.startTail = Promise.resolve(); }
  context(sender, msg = {}) {
    const work = this.contextTail.then(() => this.makeContext(sender, msg));
    this.contextTail = work.catch(() => {});
    return work;
  }
  async makeContext(sender, msg) {
    const tabId = sender.tab?.id || Number(msg.tabId);
    if (!tabId) throw new Error('AI tab is required');
    const tab = await chrome.tabs.get(tabId);
    if (!isAiUrl(tab.url)) throw new Error('Unsupported AI hostname');
    const key = conversationKey(tab.url);
    if (msg.conversationKey && msg.conversationKey !== key) throw new Error('Conversation changed; result retained for original conversation');
    const sk = `v5TabSession:${tabId}`;
    let session = (await chrome.storage.session.get(sk))[sk];
    if (!session) { session = crypto.randomUUID(); await chrome.storage.session.set({ [sk]: session }); }
    return { tabId, conversationKey: key, owner: `${chrome.runtime.id}:${session}:${await digest(key)}` };
  }
  async stateKey(ctx) { return `v5Conversation:${await digest(ctx.owner)}`; }
  async record(ctx) { const key = await this.stateKey(ctx); return (await chrome.storage.local.get(key))[key] || { context: ctx }; }
  async save(ctx, updates) { const key = await this.stateKey(ctx); await chrome.storage.local.set({ [key]: { ...await this.record(ctx), ...updates, context: ctx } }); }
  async lease(ctx, phase = 'delivery') {
    const key = `v5TabLease:${ctx.tabId}`;
    const current = (await chrome.storage.session.get(key))[key];
    if (current && current.owner !== ctx.owner && current.conversationKey === ctx.conversationKey) throw new Error('Target tab is busy');
    await chrome.storage.session.set({ [key]: { owner: ctx.owner, conversationKey: ctx.conversationKey, phase } });
  }
  async release(ctx) {
    const key = `v5TabLease:${ctx.tabId}`;
    const current = (await chrome.storage.session.get(key))[key];
    if (current?.owner === ctx.owner) await chrome.storage.session.remove(key);
  }
  async checkTarget(tabId, ctx) {
    const lease = (await chrome.storage.session.get(`v5TabLease:${tabId}`))[`v5TabLease:${tabId}`];
    if (lease && lease.owner !== ctx.owner) {
      const tab = await chrome.tabs.get(tabId);
      if (conversationKey(tab.url) === lease.conversationKey) throw new Error('Target AI tab has a protected execution/delivery in progress');
      await chrome.storage.session.remove(`v5TabLease:${tabId}`);
    }
  }
  async assertCurrent(ctx) {
    const tab = await chrome.tabs.get(ctx.tabId);
    if (!isAiUrl(tab.url) || conversationKey(tab.url) !== ctx.conversationKey) throw new Error('Original conversation is no longer open; execution paused');
  }
  async local(actions, jobId, ctx) {
    let res = await this.api.raw('/jobs', { jobId, actions }, 10000, null, ctx.owner);
    for (let tries = 0; !res.ok && tries < 2; tries++) {
      if (![0, 502, 503].includes(res.status)) break;
      await new Promise(r => setTimeout(r, 1000));
      res = await this.api.raw('/jobs', { jobId, actions }, 10000, null, ctx.owner);
    }
    if (!res.ok) throw new Error(res.error || 'Job submission failed');
    const deadline = Date.now() + 30 * 60 * 1000;
    while (Date.now() < deadline) {
      if (['succeeded', 'failed', 'interrupted'].includes(res.state)) return res.result;
      await new Promise(r => setTimeout(r, 750));
      res = await this.api.raw(`/jobs/${encodeURIComponent(jobId)}`, null, 10000, null, ctx.owner);
      if (!res.ok && ![0, 502, 503].includes(res.status)) throw new Error(res.error || 'Job lookup failed');
    }
    throw new Error('Job still pending; resume with the SAME batch ID');
  }
  start(msg, ctx) {
    const work = this.startTail.then(() => this.begin(msg, ctx));
    this.startTail = work.catch(() => {});
    return work;
  }
  async begin(msg, ctx) {
    const id = String(msg.batchId || '');
    if (!/^[A-Za-z0-9_.:-]{1,140}$/.test(id)) throw new Error('Invalid batch ID');
    const actions = msg.actions;
    if (!Array.isArray(actions) || !actions.length || actions.length > 100 || actions.some(a => !a || typeof a.action !== 'string')) throw new Error('Expected 1..100 valid actions');
    const key = `v5Batch:${await digest(ctx.owner + ':' + id)}`;
    const signature = await digest(JSON.stringify(actions));
    const existing = (await chrome.storage.local.get(key))[key];
    if (existing && existing.signature !== signature) throw new Error('Batch ID reused with different actions');
    if (!existing) await chrome.storage.local.set({ [key]: { signature, actions, context: ctx, next: 0, results: [], attachments: [] } });
    else if (existing.pausedError) {
      delete existing.pausedError;
      await chrome.storage.local.set({ [key]: existing });
    }
    this.enqueue(msg, ctx).catch(async error => {
      const cur = (await chrome.storage.local.get(key))[key];
      if (cur && !cur.complete) {
        cur.pausedError = error.message;
        await chrome.storage.local.set({ [key]: cur }).catch(() => {});
      }
      await this.api.state('error', `탭 ${ctx.tabId} · 실행 보류`, error.message).catch(() => {});
      await this.save(ctx, { delivery: 'paused', lastError: error.message }).catch(() => {});
    });
    return { ok: true, accepted: true, batchId: id, context: ctx };
  }
  async status(batchId, ctx) {
    const key = `v5Batch:${await digest(ctx.owner + ':' + batchId)}`;
    const journal = (await chrome.storage.local.get(key))[key];
    if (!journal) throw new Error('Batch not found for this conversation');
    if (journal.complete) return { ok: true, complete: true, result: journal.result };
    if (journal.pausedError && !this.active.has(`${ctx.owner}:${batchId}`)) {
      return { ok: false, complete: false, paused: true, batchId, error: journal.pausedError };
    }
    // A short polling message also resumes a journal after service-worker eviction.
    if (!this.active.has(`${ctx.owner}:${batchId}`)) {
      this.enqueue({ batchId, actions: journal.actions }, ctx).catch(async error => {
        const cur = (await chrome.storage.local.get(key))[key];
        if (cur && !cur.complete) {
          cur.pausedError = error.message;
          await chrome.storage.local.set({ [key]: cur }).catch(() => {});
        }
        await this.api.state('error', `탭 ${ctx.tabId} · 실행 보류`, error.message).catch(() => {});
        await this.save(ctx, { delivery: 'paused', lastError: error.message }).catch(() => {});
      });
    }
    return { ok: true, complete: false, batchId, next: journal.next };
  }
  enqueue(msg, ctx) {
    const id = String(msg.batchId || '');
    if (!/^[A-Za-z0-9_.:-]{1,140}$/.test(id)) throw new Error('Invalid batch ID');
    const key = `${ctx.owner}:${id}`;
    if (this.active.has(key)) return this.active.get(key);
    const work = this.tail.then(() => this.execute(msg, ctx));
    this.tail = work.catch(async () => { await this.release(ctx); }); this.active.set(key, work);
    work.finally(() => this.active.delete(key)).catch(() => {});
    return work;
  }
  async execute(msg, ctx) {
    const actions = msg.actions;
    if (!Array.isArray(actions) || !actions.length || actions.length > 100 || actions.some(a => !a || typeof a.action !== 'string')) throw new Error('Expected 1..100 valid actions');
    const batchKey = `v5Batch:${await digest(ctx.owner + ':' + msg.batchId)}`;
    const signature = await digest(JSON.stringify(actions));
    let journal = (await chrome.storage.local.get(batchKey))[batchKey];
    if (journal && journal.signature !== signature) throw new Error('Batch ID reused with different actions');
    if (journal?.complete) return journal.result;
    journal ||= { signature, actions, context: ctx, next: 0, results: [], attachments: [] };
    const persist = () => chrome.storage.local.set({ [batchKey]: journal });
    await persist(); await this.lease(ctx, 'execution'); await this.save(ctx, { batchId: msg.batchId, delivery: 'executing' });
    for (let i = journal.next; i < actions.length; i++) {
      const act = { ...actions[i] }; await this.assertCurrent(ctx);
      await this.api.state('running', `탭 ${ctx.tabId} · ${i+1}/${actions.length}: ${act.action}`, '', { step: i+1, total: actions.length });
      let r; const browser = this.api.browserActions.has(act.action);
      if (browser && journal.inFlight === i) {
        r = { ok: false, interrupted: true, error: 'Browser action outcome uncertain; not replayed automatically' };
      } else {
        journal.inFlight = i; await persist();
        try {
          if (browser) {
            if (act.tabId == null && !['list_tabs', 'open_tab'].includes(act.action)) act.tabId = ctx.tabId;
            if (act.tabId) await this.checkTarget(Number(act.tabId), ctx);
            r = await this.api.browser(act, ctx.tabId);
            if (typeof r?.dataUrl === 'string' && act.attach !== false) {
              journal.attachments.push({ step: i+1, ...r, action: act.action }); delete r.dataUrl;
            }
          } else {
            const response = await this.local([act], `${msg.batchId}.${i}`, ctx);
            r = response?.results?.[0]?.result || response;
            if (response?.resultArchive) journal.attachments.push({ ...response.resultArchive, step: i+1 });
            for (const artifact of response?.outputArtifacts || []) journal.attachments.push({ ...artifact, step: i+1 });
          }
        } catch (e) {
          if (!browser) throw e; // retain in-flight journal and resume the same server job
          r = { ok: false, error: e.message, uncertain: true };
        }
      }
      r = this.api.normalize(act.action, r);
      if (r.artifactId && act.attach !== false) journal.attachments.push({ step: i+1, action: act.action, ...r });
      journal.results.push({ step: i+1, action: act.action, ok: r.ok, result: r });
      journal.next = i+1; delete journal.inFlight; await persist();
      if (!r.ok) break;
    }
    const browserOutput = journal.results.filter(r => this.api.browserActions.has(r.action));
    const needsArchive = value => typeof value === 'string' ? value.length > 4000 : Array.isArray(value)
      ? value.length > 60 || value.some(needsArchive) : value && typeof value === 'object' ? Object.values(value).some(needsArchive) : false;
    if (browserOutput.length && (JSON.stringify(browserOutput).length > 12000 || needsArchive(browserOutput))) {
      const archive = await this.local([{ action: 'archive_result', data: { schema: 'gnfl.results/1', results: browserOutput } }], `${msg.batchId}.report`, ctx);
      const meta = archive?.results?.[0]?.result;
      if (!meta?.artifactId) throw new Error('Full browser result archive could not be saved; resume same batch');
      journal.attachments.push(meta);
    }
    const result = { ok: journal.results.length === actions.length && journal.results.every(r => r.ok), batchId: msg.batchId,
      agentVersion: '5.1.0', batchCount: actions.length, executed: journal.results.length, results: journal.results, attachments: journal.attachments, context: ctx };
    journal.complete = true; journal.result = result; await persist();
    await this.save(ctx, { lastResult: result, delivery: 'pending' });
    await this.api.state(result.ok ? 'done' : 'error', `탭 ${ctx.tabId} · ${result.ok ? '실행 완료' : '실행 중단'}`);
    return result;
  }
  async chunk(msg, ctx) {
    if (!/^[a-f0-9]{32}$/.test(msg.artifactId)) throw new Error('Invalid artifact ID');
    return this.api.raw(`/artifacts/${msg.artifactId}?offset=${Number(msg.offset || 0)}`, null, 10000, null, ctx.owner);
  }
}
