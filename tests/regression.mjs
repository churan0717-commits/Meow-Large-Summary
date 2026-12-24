// Isolated regression checks. No live ST server, credentials, or model calls.
// Run: node --experimental-vm-modules --test tests/regression.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { SourceTextModule, SyntheticModule, createContext } from 'node:vm';
import { DEFAULT_PROMPT, DEFAULT_MERGED_PROMPT, defaultPrompt } from '../modules/settings.js';
import { PREVIOUS_DEFAULT_PROMPT, PREVIOUS_DEFAULT_MERGED_PROMPT, LEGACY_DEFAULT_PROMPT, PRIOR_DEFAULT_PROMPT, PRIOR_DEFAULT_MERGED_PROMPT, PRIOR_MEMORY_PROMPT, PRIOR_MEMORY_MERGED_PROMPT } from '../modules/legacy-prompts.js';

const source = await readFile(process.env.MEOW_TEST_SOURCE || new URL('../index.js', import.meta.url), 'utf8');
const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
const markupSource = await readFile(new URL('../modules/settings-ui.js', import.meta.url), 'utf8');
const stylesheet = await readFile(new URL('../style.css', import.meta.url), 'utf8');

// v2.3.0 predates __TAURITAVERN_HOST__; do not model all TT versions as Canary.
const tauriHosts = [
    ['TT 2.3.0', { __TAURI_RUNNING__: true, __TAURITAVERN__: { abiVersion: 1 } }],
    ['TT Canary', { __TAURITAVERN_HOST__: { platform: 'android', kind: 'mobile' } }],
];

test('1.14–1.17 world list fallback refreshes before create and sees later lists', async () => {
    const f = await fixture();
    delete f.context.getWorldInfoNames;
    let listed = false;
    const save = f.context.saveWorldInfo;
    f.context.saveWorldInfo = async (name, data) => { await save(name, data); listed = true; };
    f.context.updateWorldInfoList = async () => {
        f.sandbox.__fixtures.worldInfo.world_names = listed ? [f.api.state().settings.worldBookName] : [];
    };
    const book = await f.api.evaluate('ensureWorldBook()');
    assert.ok(book.entries);
    assert.equal(f.writes.length, 1);
    await f.api.evaluate('ensureWorldBook()');
    assert.equal(f.writes.length, 1, 'existing book must not be overwritten by an empty one');
    f.sandbox.__fixtures.worldInfo.world_names = ['renamed'];
    assert.deepEqual(Array.from(await f.api.evaluate('worldInfoNames(getContext())')), ['renamed']);
});

test('1.14 end-to-end save and hide requires both unmarked and entry-traced previews', async () => {
    const f = await fixture();
    f.api.evaluate('__fixtures.verifyInjection = verifySummaryInjection;');
    f.prepareSummary();
    f.api.evaluate('verifySummaryInjection = __fixtures.verifyInjection;');
    delete f.context.eventTypes.WORLDINFO_SCAN_DONE;
    f.context.eventSource.on('entries-loaded', f.api.evaluate('lightCurrentMemory'));
    let previews = 0;
    f.context.generate = async (_type, _options, dryRun) => {
        assert.equal(dryRun, true);
        assert.equal(f.executed.length, 0);
        const entry = { ...bookEntry(f), world: f.api.state().settings.worldBookName };
        const original = structuredClone(entry);
        const lore = { globalLore: [entry], chatLore: [], characterLore: [], personaLore: [] };
        await f.context.eventSource.emit('entries-loaded', lore);
        assert.deepEqual(entry, original);
        f.api.onFinalPromptData({ prompt: lore.globalLore[0].content }, true);
        previews++;
    };
    assert.equal(await f.api.runLargeSummary(), true);
    assert.equal(previews, 2);
    assert.deepEqual(f.executed, ['/hide 0-9']);
    assert.ok(!JSON.stringify(f.writes).includes('MEWO_VERIFY_'));
    assert.deepEqual([...f.handlers.get('entries-loaded')], [f.api.evaluate('lightCurrentMemory')], 'the verifier removes its own listener');
});

for (const [host, globals] of tauriHosts) for (const status of [404, 501]) test(`${host} missing post-processing route ${status} uses strict local preview without changing settings`, async () => {
    const f = await fixture();
    Object.assign(f.sandbox, structuredClone(globals));
    f.api.evaluate(`prepareChatPreview = async (_, messages) => ({ messages, chat_completion_source: 'custom', custom_prompt_post_processing: 'strict' });`);
    let requests = 0;
    f.sandbox.fetch = async url => {
        assert.equal(url, '/api/backends/chat-completions/process');
        requests++;
        return new Response('{}', { status });
    };
    const settingsBefore = structuredClone(f.context.chatCompletionSettings);
    const result = await f.api.evaluate('processedPreview(getContext(), { prompt: [{role:"assistant",content:"source"}] })');
    assert.deepEqual(structuredClone(result), [{ role: 'user', content: "Let's get started." }, { role: 'assistant', content: 'source' }]);
    assert.deepEqual(f.context.chatCompletionSettings, settingsBefore);
    assert.equal(requests, 1);
    assert.equal(f.executed.length, 0);
    f.api.evaluate(`prepareChatPreview = async (_, messages) => ({ messages, chat_completion_source: 'custom', custom_prompt_post_processing: '' });`);
    assert.equal((await f.api.evaluate('processedPreview(getContext(), { prompt: [{role:"user",content:"source"}] })'))[0].content, 'source');
    assert.equal(requests, 1);
});

for (const [host, globals, tauri] of [
    ...tauriHosts.map(([host, globals]) => [host, globals, true]),
    ['TT platform ABI', { __TAURITAVERN__: { abiVersion: 1 } }, true],
    ['TT legacy flag', { __TAURI_RUNNING__: true }, true],
    ['ST', {}, false],
    ['other Tauri app', { __TAURI__: {}, __TAURI_INTERNALS__: {} }, false],
    ['inactive TT flag', { __TAURI_RUNNING__: false }, false],
]) {
    test(`HTML post-processing preview (${host}) reports route and remedy without bypassing verification`, async () => {
        const f = await fixture();
        Object.assign(f.sandbox, structuredClone(globals));
        f.api.evaluate(`prepareChatPreview = async (_, messages) => ({ messages, chat_completion_source: 'custom', custom_prompt_post_processing: 'strict' });`);
        let requests = 0;
        f.sandbox.fetch = async url => {
            assert.equal(url, '/api/backends/chat-completions/process');
            requests++;
            return new Response('<!DOCTYPE html><html>private gateway page</html>');
        };
        const preview = f.api.evaluate('processedPreview(getContext(), { prompt: [{role:"assistant",content:"source"}] })');
        if (tauri) assert.equal((await preview)[0].content, "Let's get started.");
        else await assert.rejects(preview, error => {
            assert.match(error.message, /HTML/);
            assert.match(error.message, /HTTP 200/);
            assert.match(error.message, /\/api\/backends\/chat-completions\/process/);
            assert.match(error.message, /检查.*路由/);
            assert.doesNotMatch(error.message, /private gateway page|Unexpected token/);
            return true;
        });
        assert.equal(requests, 1);
        assert.equal(f.writes.length, 0);
        assert.equal(f.executed.length, 0);
    });
}

for (const [host, globals] of tauriHosts) test(`${host} prefers a native preview and never falls back on auth, server, invalid JSON or cancellation errors`, async () => {
    const f = await fixture();
    Object.assign(f.sandbox, structuredClone(globals));
    f.api.evaluate(`prepareChatPreview = async (_, messages) => ({ messages, chat_completion_source: 'custom', custom_prompt_post_processing: 'strict' });`);
    f.sandbox.fetch = async () => Response.json({ messages: [{ role: 'user', content: 'native result' }] });
    assert.equal((await f.api.evaluate('processedPreview(getContext(), {prompt:[]})'))[0].content, 'native result');
    for (const status of [401, 403, 500, 502]) {
        f.sandbox.fetch = async () => new Response('', { status });
        await assert.rejects(f.api.evaluate('processedPreview(getContext(), {prompt:[]})'), error => error.status === status);
    }
    f.sandbox.fetch = async () => new Response('{broken');
    await assert.rejects(f.api.evaluate('processedPreview(getContext(), {prompt:[]})'), error => error.code === 'INVALID_JSON_RESPONSE');
    f.api.evaluate('activeRun = { controller: new AbortController() };');
    f.sandbox.fetch = async () => {
        f.api.evaluate('activeRun.controller.abort(new Error("cancelled before fallback"))');
        return new Response('<html>fallback</html>');
    };
    await assert.rejects(f.api.evaluate('processedPreview(getContext(), {prompt:[]})'), /cancelled before fallback/);
});

for (const [host, globals] of tauriHosts) for (const flow of ['auto', 'retry']) test(`${host} strict ${flow}: counts and verifies locally, sends one unchanged model request`, async () => {
    const f = await fixture({ streamSummary: false });
    Object.assign(f.sandbox, structuredClone(globals));
    f.context.chatCompletionSettings = { chat_completion_source: 'custom', custom_prompt_post_processing: 'strict' };
    const settingsBefore = structuredClone(f.context.chatCompletionSettings);
    f.api.evaluate('__fixtures.verifyInjection = verifySummaryInjection;');
    f.prepareSummary({ nativeRequest: true });
    f.api.evaluate(`verifySummaryInjection = __fixtures.verifyInjection;
        prepareChatPreview = async (context, messages) => ({ ...context.chatCompletionSettings, messages });`);
    let modelCalls = 0, previewCalls = 0, counts = 0, healthy = flow === 'auto';
    f.context.countForTest = messages => {
        counts++;
        assert.equal(messages[0].role, 'system');
        assert.ok(messages.slice(1).every(message => message.role !== 'system'));
        return f.writes.length ? 1000 : 70000;
    };
    const normalFetch = f.sandbox.fetch;
    f.sandbox.fetch = async (url, init) => {
        if (url.endsWith('/process')) { previewCalls++; return new Response('<!DOCTYPE html><html>TT fallback</html>'); }
        if (url.endsWith('/generate')) {
            modelCalls++;
            assert.equal(JSON.parse(init.body).custom_prompt_post_processing, 'strict');
            return Response.json({ choices: [{ message: { content: '可靠的总结正文' }, finish_reason: 'stop' }] });
        }
        return normalFetch(url, init);
    };
    f.context.generate = async (_type, _options, dryRun) => {
        if (dryRun) {
            const entry = bookEntry(f);
            const entries = new Map(healthy && entry ? [['entry', { ...entry, world: f.api.state().settings.worldBookName }]] : []);
            await f.context.eventSource.emit('worldinfo-scan-done', { activated: { entries } });
            f.api.onFinalPromptData({ prompt: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'source' },
                { role: 'system', content: entry?.content ?? 'lore' }] }, true);
            return;
        }
        const payload = { type: 'quiet', ...f.context.chatCompletionSettings, messages: [{ role: 'user', content: 'source' }] };
        f.api.onMainApiRequest(payload);
        return (await (await f.sandbox.fetch('/api/backends/chat-completions/generate', { body: JSON.stringify(payload) })).json()).choices[0].message.content;
    };
    if (flow === 'auto') {
        await f.api.checkAfterReply({ chatId: 'chat-a', characterId: 0, onOpen: true, locked: false });
        assert.ok(counts >= 2);
    } else {
        await f.api.runLargeSummary();
        assert.equal(f.executed.length, 0);
        assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.phase, 'saved');
        healthy = true;
        await f.api.evaluate('recoverLatestSummary("retry")');
    }
    assert.equal(modelCalls, 1);
    assert.ok(previewCalls >= 1);
    assert.deepEqual(f.executed, ['/hide 0-9']);
    assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.phase, 'complete');
    assert.deepEqual(f.context.chatCompletionSettings, settingsBefore);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('JSON reads accept valid bodies regardless of MIME type and distinguish empty, malformed, HTML and HTTP failures', async () => {
    const f = await fixture();
    for (const [body, type, code] of [
        ['<!DOCTYPE html><html>private-page</html>', 'text/plain', 'HTML_RESPONSE'],
        [' \n<html>private-page</html>', 'text/html', 'HTML_RESPONSE'],
        ['', 'application/json', 'INVALID_JSON_RESPONSE'],
        ['{"broken":', 'application/json', 'INVALID_JSON_RESPONSE'],
    ]) {
        f.sandbox.fetch = async () => new Response(body, { headers: { 'content-type': type } });
        await assert.rejects(f.api.evaluate('fetchJson("https://user:password@host/api/read?token=secret#private")'), error => {
            assert.equal(error.code, code);
            assert.equal(error.status, 200);
            assert.match(error.message, /\/api\/read/);
            assert.doesNotMatch(error.message, /private|password|secret|broken|Unexpected token/);
            return true;
        });
    }
    f.sandbox.fetch = async () => new Response('{"ok":true}', { headers: { 'content-type': 'text/html' } });
    assert.equal((await f.api.evaluate('fetchJson("/api/read")')).ok, true);
    f.sandbox.fetch = async () => new Response(null, { status: 204 });
    assert.equal(await f.api.evaluate('fetchJson("/api/read")'), null);
    for (const status of [401, 403, 404, 501, 502]) {
        f.sandbox.fetch = async () => new Response('<html>private-page</html>', { status });
        await assert.rejects(f.api.evaluate('fetchJson("/api/read")'), error => error.status === status && error.code === 'HTTP_ERROR');
    }
    const interruption = new Error('connection interrupted');
    f.sandbox.fetch = async () => ({ ok: true, status: 200, text: async () => { throw interruption; } });
    await assert.rejects(f.api.evaluate('fetchJson("/api/read")'), error => error === interruption);
});

test('HTML world-book readback preserves the saved summary and blocks hiding and automatic retry', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.sandbox.fetch = async () => new Response('<!DOCTYPE html><html>login</html>');
    await f.api.runLargeSummary();
    assert.ok(f.writes.length > 0);
    assert.equal(f.executed.length, 0);
    assert.ok(f.context.chat.every(message => !message.is_system));
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false);
    assert.ok(f.notices.some(notice => String(notice.args[0]).includes('/api/worldinfo/get')));
});

test('summary stream on an older WebView uses the existing host fetch bridge and restores it', async () => {
    const f = await fixture();
    f.prepareSummary({ nativeRequest: true });
    f.sandbox.AbortSignal = {};
    const originalFetch = f.sandbox.fetch;
    let requests = 0;
    const bridge = async (url, init) => {
        if (!url.includes('/generate')) return originalFetch(url, init);
        requests++;
        assert.ok(init.signal);
        return new Response('data: {"choices":[{"delta":{"content":"兼容总结"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    };
    f.sandbox.fetch = bridge;
    f.context.generate = async () => {
        const payload = { type: 'quiet', messages: [{ role: 'user', content: '剧情' }] };
        f.api.onMainApiRequest(payload);
        const response = await f.sandbox.fetch('/api/backends/chat-completions/generate', {
            body: JSON.stringify(payload), signal: new AbortController().signal,
        });
        return (await response.json()).choices[0].message.content;
    };
    assert.equal(await f.api.runLargeSummary(), true);
    assert.equal(requests, 1);
    assert.equal(f.sandbox.fetch, bridge);
    assert.match(bookEntry(f).content, /兼容总结/);
});

const bookEntry = f => Object.values(f.writes.at(-1)?.data.entries ?? {}).find(entry =>
    entry.extensions?.auto_large_summary?.archiveId === f.api.evaluate('getContext().chatMetadata.auto_large_summary?.archiveId'));

for (const scenario of ['full', 'sparse', 'trimmed', 'transformed', 'missing-event', 'missing-interceptor', 'macro', 'text-full', 'text-trimmed', 'reserialized', 'final-text-changed', 'secondary-unobserved', 'secondary-reserialized']) {
    test(`summary coverage ${scenario}: no extra model call and no unsafe hide`, async () => {
        const secondary = scenario.startsWith('secondary-');
        const f = await fixture({ autoEnabled: false, streamSummary: false, apiMode: secondary ? 'secondary' : 'main',
            secondaryUrl: 'https://secondary.test/v1', secondaryModel: 'test' });
        f.prepareSummary({ nativeRequest: true, coverage: true });
        const textCompletion = scenario.startsWith('text-');
        f.context.mainApi = textCompletion ? 'kobold' : 'openai';
        if (scenario === 'sparse') {
            for (const index of [2, 23, 29]) delete f.context.chat[index];
        }
        const original = structuredClone(f.context.chat);
        const fetch = f.sandbox.fetch;
        let calls = 0;
        f.sandbox.fetch = async (url, init) => {
            if (!url.includes('/generate')) return fetch(url, init);
            calls++;
            assert.ok(!init.body.includes('MEWO_VERIFY'), 'coverage never adds source markers');
            return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '完整总结' } }] }));
        };
        f.context.generate = async () => {
            f.api.onGenerationAfterCommands('quiet', {}, false);
            const core = f.context.chat.filter(message => !message.is_system).map((message, index) => ({ ...message, index }));
            if (scenario === 'transformed') core[0].mes = '<% if (true) { %>楼层零<% } %>';
            if (scenario === 'macro') {
                core[0].mes = '{{user}}的承诺';
                f.context.substituteParamsExtended = text => text.replace('{{user}}', '旅行者');
            }
            if (scenario !== 'missing-interceptor') f.interceptor(core, 120000, () => assert.fail('unexpected abort'), 'quiet');
            const messages = core.slice(scenario.endsWith('trimmed') ? 25 : 0).map(message => ({ role: message.is_user ? 'user' : 'assistant', content: message.mes }));
            if (textCompletion) {
                const payload = { prompt: messages.map(message => message.content).join('\n'), max_length: 4096 };
                await f.context.eventSource.emit('after-data', payload, false);
                f.api.onFinalPromptData(payload, false);
                const response = await f.sandbox.fetch('/api/backends/kobold/generate', { body: JSON.stringify(payload) });
                return (await response.json()).choices[0].message.content;
            }
            if (scenario === 'macro') messages[0].content = '旅行者的承诺';
            if (scenario !== 'missing-event') await f.context.eventSource.emit('prompt-ready', { chat: messages, dryRun: false });
            if (scenario === 'transformed') messages[0].content = '楼层零';
            const payload = { type: 'quiet', model: 'mock', messages };
            f.api.onMainApiRequest(payload);
            if (scenario === 'secondary-unobserved') return '宿主已返回正文，最终发送过程不可见';
            if (scenario === 'final-text-changed') payload.messages[0].content += '额外文字';
            const body = scenario.endsWith('reserialized') ? JSON.stringify(Object.fromEntries(Object.entries(payload).reverse()), null, 2) : JSON.stringify(payload);
            const response = await f.sandbox.fetch('/api/backends/chat-completions/generate', { body });
            return (await response.json()).choices[0].message.content;
        };
        const completed = await f.api.runLargeSummary({ manual: true });
        const passes = ['full', 'sparse', 'transformed', 'macro', 'text-full', 'reserialized', 'secondary-reserialized'].includes(scenario);
        assert.equal(calls, passes || scenario === 'final-text-changed' ? 1 : 0);
        assert.equal(Boolean(completed), passes);
        const expectedHide = scenario === 'sparse' ? '/hide 0-7' : '/hide 0-9';
        assert.deepEqual(f.executed, passes ? [expectedHide] : []);
        if (scenario === 'sparse') {
            assert.equal(f.context.chat.filter(message => !message.is_system).length, 20);
            assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.changes.length, 7);
        }
        assert.equal(f.api.state().sendLockDepth, 0);
        assert.equal(f.handlers.get('prompt-ready')?.size ?? 0, 0, 'observer removed');
        assert.equal(f.handlers.get('after-data')?.size ?? 0, 0, 'text observer removed');
        if (!passes) {
            assert.deepEqual(f.context.chat, original);
            assert.equal(f.writes.length, 0);
            assert.equal(f.context.chatMetadata.auto_large_summary.coverageBlocked, true);
            assert.equal(f.controls.get('.als-rebuild').hidden, true);
            assert.equal(f.api.evaluate('summaryJob(getContext().chatMetadata.auto_large_summary.archiveId)'), null);
            if (scenario === 'final-text-changed' || scenario === 'secondary-unobserved') assert.match(f.controls.get('.als-status').textContent, /最终请求.*手改/);
            assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false);
        }
    });
}

for (const [label, shield, expectRoles, target] of [
    ['Gemini 4 default', {}, ['user', 'assistant', 'tool']],
    ['PG Gemini 4 custom relay default', {}, ['user', 'assistant', 'tool'], { chat_completion_source: 'custom', model: 'pg-gemini-4-hydrogen' }],
    ['Gemini 4 embedded model alias default', {}, ['user', 'assistant', 'tool'], { chat_completion_source: 'custom', model: 'relay.gemini-4preview' }],
    ['off', { geminiShieldInput: false, geminiShieldOutput: false }, ['user']],
    ['input', { geminiShieldInput: true, geminiShieldOutput: false }, ['user', 'assistant', 'tool']],
    ['input+output', { geminiShieldInput: true, geminiShieldOutput: true }, ['system', 'user', 'assistant', 'tool']],
]) {
    test(`Gemini shield ${label}: coverage still verified, wire request wrapped, summary saved`, async () => {
        const f = await fixture({ autoEnabled: false, streamSummary: false, ...shield });
        f.prepareSummary({ nativeRequest: true, coverage: true });
        f.context.mainApi = 'openai';
        const fetch = f.sandbox.fetch;
        let sent = null;
        f.sandbox.fetch = async (url, init) => {
            if (!url.includes('/generate')) return fetch(url, init);
            sent = JSON.parse(init.body);
            if (shield.geminiShieldOutput) {
                const chunk = { candidates: [{ content: { parts: [{ functionCall: { name: 'meow_submit_summary', args: { content: '工具交回的总结' } } }] }, finishReason: 'STOP' }] };
                return new Response(`data: ${JSON.stringify(chunk)}\n\n`);
            }
            return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '完整总结' } }] }));
        };
        f.context.generate = async () => {
            f.api.onGenerationAfterCommands('quiet', {}, false);
            const core = f.context.chat.filter(message => !message.is_system).map((message, index) => ({ ...message, index }));
            f.interceptor(core, 120000, () => assert.fail('unexpected abort'), 'quiet');
            const messages = core.map(message => ({ role: message.is_user ? 'user' : 'assistant', content: message.mes }));
            await f.context.eventSource.emit('prompt-ready', { chat: messages, dryRun: false });
            const payload = { type: 'quiet', chat_completion_source: 'makersuite', model: 'gemini-4-argon', custom_prompt_post_processing: 'semi', messages, ...target };
            f.api.onMainApiRequest(payload);
            const response = await f.sandbox.fetch('/api/backends/chat-completions/generate', { body: JSON.stringify(payload) });
            return (await response.json()).choices[0].message.content;
        };
        const completed = await f.api.runLargeSummary({ manual: true });
        assert.ok(completed, 'summary completed');
        assert.ok(sent, 'one model call');
        const roles = sent.messages.map(message => message.role);
        assert.deepEqual(roles.filter(role => role !== 'system'), expectRoles.filter(role => role !== 'system'));
        if (expectRoles.includes('tool')) {
            assert.equal(sent.messages.at(-1).role, 'tool');
            assert.ok(!sent.messages.slice(0, -1).some(message => String(message.content ?? '').includes(f.context.chat.find(m => !m.is_system).mes)), 'source only inside the tool result');
            assert.equal(sent.custom_prompt_post_processing, 'semi_tools');
        } else assert.equal(sent.tools, undefined);
        assert.equal(sent.stream, Boolean(shield.geminiShieldOutput));
        assert.match(bookEntry(f).content, shield.geminiShieldOutput ? /工具交回的总结/ : /完整总结/);
        assert.deepEqual(f.executed, ['/hide 0-9']);
    });
}

for (const change of ['edit', 'delete', 'swipe']) {
    test(`historical ${change} offers a choice and refuses full-history rebuilding without a checkpoint`, async () => {
        const f = await fixture({ autoEnabled: false });
        f.prepareSummary();
        await f.api.runLargeSummary({ manual: true });
        if (change === 'edit') f.context.chat[1].mes = '已纠正的旧事';
        if (change === 'delete') f.context.chat.splice(1, 1);
        if (change === 'swipe') f.context.chat[1].swipe_id = 1;
        f.api.evaluate('onChatContentChanged()');
        const book = f.sandbox.__fixtures.book();
        assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, true);
        assert.equal(f.controls.get('.als-compact').disabled, true);
        const writes = f.writes.length;
        assert.equal(await f.api.runLargeSummary({ operation: 'compact' }), undefined);
        f.api.evaluate('requestMainApiSummary = async () => { throw new Error("must not call model"); };');
        assert.equal(await f.api.runLargeSummary({ operation: 'rebuild' }), false);
        assert.equal(f.writes.length, writes);
        assert.deepEqual(f.sandbox.__fixtures.book(), book);
        assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, true);
        assert.ok(f.notices.some(n => String(n.args[0]).includes('没有可复用的有效旧总结')));
    });
}

async function prepareChangedMemory(f) {
    f.prepareSummary();
    await f.api.runLargeSummary({ manual: true });
    f.context.chat.push(...Array.from({ length: 25 }, (_, i) => ({ mes: `后续剧情 ${i}`, name: '角色 A' })));
    await f.api.runLargeSummary({ manual: true });
    f.context.chat[40].mes = '修改旧事';
    f.api.evaluate('onChatContentChanged()');
}

test('reloading reconciles old source digests and undoing a checkpoint update restores the warning', async () => {
    const f = await fixture({ autoEnabled: false });
    await prepareChangedMemory(f);
    delete f.context.chatMetadata.auto_large_summary.sourceDigest;
    f.api.evaluate('reconcileArchiveMetadata(getContext().chatMetadata.auto_large_summary, currentSummaryEntry)');
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, true);
    assert.equal(await f.api.runLargeSummary({ operation: 'rebuild' }), true);
    await f.api.evaluate('recoverLatestSummary("undo")');
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, true);
});

test('memory update for a long hidden chat sends only a valid checkpoint and the changed suffix', async () => {
    const f = await fixture({ autoEnabled: false, keepRecent: 14, summaryStrategy: 'segmented' });
    f.prepareSummary();
    f.context.chat = Array.from({ length: 1100 }, (_, i) => ({ mes: `初始原文 ${i}`, name: '角色 A' }));
    f.api.evaluate('requestMainApiSummary = async () => "有效的旧记忆";');
    await f.api.runLargeSummary({ manual: true });
    f.context.chat.push(...Array.from({ length: 85 }, (_, i) => ({ mes: `后续原文 ${i}`, name: '角色 A' })));
    f.api.evaluate('requestMainApiSummary = async () => "含末尾事件的总结";');
    await f.api.runLargeSummary({ manual: true });
    f.context.chat.pop();
    f.api.evaluate(`onChatContentChanged(); requestMainApiSummary = async (_ctx, prompt, options) => {
        __fixtures.updatePrompt = prompt; __fixtures.updateOptions = options; return '修正后的完整记忆';
    };`);
    assert.equal(await f.api.runLargeSummary({ operation: 'rebuild' }), true);
    assert.ok(f.sandbox.__fixtures.updatePrompt.includes('有效的旧记忆'));
    assert.ok(f.sandbox.__fixtures.updatePrompt.includes('后续原文 83'));
    assert.ok(!f.sandbox.__fixtures.updatePrompt.includes('初始原文 0'));
    assert.ok(!f.sandbox.__fixtures.updatePrompt.includes('后续原文 84'));
    assert.ok(!f.sandbox.__fixtures.updatePrompt.includes('含末尾事件的总结'));
    assert.equal(f.sandbox.__fixtures.updateOptions.sourceOnly, true);
    assert.equal(bookEntry(f).content, '修正后的完整记忆');
    assert.equal(bookEntry(f).extensions.auto_large_summary.records.length, 3);
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, undefined);
});

test('deleting floor 99 can restore a valid floor-98 summary without calling a model', async () => {
    const f = await fixture({ autoEnabled: false });
    f.prepareSummary();
    f.context.chat = Array.from({ length: 99 }, (_, i) => ({ mes: `原文 ${i}` }));
    f.api.evaluate('requestMainApiSummary = async () => "到98层的有效总结";');
    await f.api.runLargeSummary({ manual: true });
    f.context.chat.push({ mes: '将删除的99层' });
    f.api.evaluate('requestMainApiSummary = async () => "到99层的旧总结";');
    await f.api.runLargeSummary({ manual: true });
    f.context.chat.pop();
    f.api.evaluate(`onChatContentChanged(); requestMainApiSummary = async () => { throw new Error('不应调用模型'); };`);
    assert.equal(await f.api.runLargeSummary({ operation: 'rebuild' }), true);
    assert.equal(bookEntry(f).content, '到98层的有效总结');
    assert.equal(bookEntry(f).extensions.auto_large_summary.sourceEnd, 98);
});

for (const choice of ['keep', 'cancel', 'save-error']) {
    test(`keep-memory choice ${choice} preserves world book, provenance and visibility`, async () => {
        const f = await fixture();
        await prepareChangedMemory(f);
        const book = f.sandbox.__fixtures.book();
        const sourceDigest = f.context.chatMetadata.auto_large_summary.sourceDigest;
        const commands = [...f.executed];
        const visible = f.context.chat.map(message => message.is_system);
        f.api.evaluate('requestMainApiSummary = async () => { throw new Error("must not call model"); };');
        if (choice === 'cancel') f.sandbox.window.confirm = () => false;
        if (choice === 'save-error') f.context.saveMetadata = async () => { throw new Error('save failed'); };
        assert.equal(await f.api.evaluate('retainCurrentMemory()'), choice === 'keep');
        assert.deepEqual(f.sandbox.__fixtures.book(), book);
        assert.deepEqual(f.executed, commands);
        assert.deepEqual(f.context.chat.map(message => message.is_system), visible);
        assert.equal(f.context.chatMetadata.auto_large_summary.sourceDigest, sourceDigest);
        assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, choice === 'keep' ? undefined : true);
        if (choice === 'keep') {
            f.api.evaluate('reconcileArchiveMetadata(getContext().chatMetadata.auto_large_summary,currentSummaryEntry)');
            assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, undefined, 'reloading keeps the explicit choice');
            assert.equal(f.api.evaluate('canSummarize(getContext(),true)'), true);
            f.context.chat.push({ mes: '继续聊天' });
            f.api.evaluate('onChatContentChanged()');
            assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, undefined);
            f.context.chat[40].mes = '再次修改';
            f.api.evaluate('onChatContentChanged()');
            assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, true);
            assert.equal(f.context.chatMetadata.auto_large_summary.sourceChangeAcknowledgement, undefined);
        }
        assert.equal(f.api.state().sendLockDepth, 0);
    });
}

test('ordinary summaries can continue after keeping memory and clear the old acknowledgement', async () => {
    const f = await fixture();
    await prepareChangedMemory(f);
    assert.equal(await f.api.evaluate('retainCurrentMemory()'), true);
    f.context.chat.push(...Array.from({ length: 25 }, (_, i) => ({ mes: `接受后的新剧情 ${i}` })));
    f.api.evaluate('onChatContentChanged(); requestMainApiSummary = async () => "新的剧情总结";');
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, undefined);
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceChangeAcknowledgement, undefined);
    assert.ok(bookEntry(f).content.includes('新的剧情总结'));
});

for (const empty of ['deleted', 'blank']) {
    test(`rebuild refuses ${empty} source without calling the model or replacing saved memory`, async () => {
        const f = await fixture({ autoEnabled: false });
        f.prepareSummary();
        await f.api.runLargeSummary({ manual: true });
        const book = f.sandbox.__fixtures.book();
        const writes = f.writes.length;
        const commands = [...f.executed];
        f.context.chat = empty === 'deleted' ? [] : [{ mes: '  \n ' }, { mes: '' }];
        f.api.evaluate(`onChatContentChanged();
            requestMainApiSummary = async () => { __fixtures.rebuildCalls = (__fixtures.rebuildCalls ?? 0) + 1; return '没有原文的总结'; };`);
        assert.notEqual(await f.api.runLargeSummary({ operation: 'rebuild' }), true);
        assert.equal(f.sandbox.__fixtures.rebuildCalls ?? 0, 0);
        assert.equal(f.writes.length, writes);
        assert.deepEqual(f.sandbox.__fixtures.book(), book);
        assert.deepEqual(f.executed, commands);
        assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, true);
        assert.equal(f.api.state().sendLockDepth, 0);
    });
}

test('rebuild keeps stale-source warning if original text changes while its result is being saved', async () => {
    const f = await fixture({ autoEnabled: false });
    await prepareChangedMemory(f);
    f.context.chat[40].mes = '第一次修订';
    f.api.evaluate('onChatContentChanged(); requestMainApiSummary = async () => "重建结果";');
    const commands = [...f.executed];
    const save = f.context.saveWorldInfo.bind(f.context);
    let changed = false;
    f.context.saveWorldInfo = async (name, data) => {
        await save(name, data);
        const operation = data.entries[0]?.extensions?.auto_large_summary?.lastOperation;
        if (!changed && operation?.operation === 'rebuild' && operation.phase === 'saved') {
            changed = true;
            f.context.chat[40].mes = '保存期间再次修订';
            f.api.evaluate('onChatContentChanged()');
        }
    };
    assert.notEqual(await f.api.runLargeSummary({ operation: 'rebuild' }), true);
    assert.equal(changed, true);
    assert.deepEqual(f.executed, commands);
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, true);
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false);
    assert.equal(f.controls.get('.als-rebuild').hidden, false);
    assert.equal(f.api.state().sendLockDepth, 0);
});

for (const failure of ['model-error', 'cancelled', 'source-edited']) {
    test(`rebuild ${failure} keeps previous memory and visibility intact`, async () => {
        const f = await fixture({ autoEnabled: false });
        await prepareChangedMemory(f);
        f.context.chat[40].mes = '重建前修订';
        f.api.evaluate('onChatContentChanged()');
        const book = f.sandbox.__fixtures.book();
        const commands = [...f.executed];
        const visible = f.context.chat.map(message => message.is_system);
        f.sandbox.__fixtures.rebuildFailure = failure;
        f.api.evaluate(`requestMainApiSummary = async () => {
            if (__fixtures.rebuildFailure === 'model-error') throw new Error('模拟 API 失败');
            if (__fixtures.rebuildFailure === 'cancelled') cancelCurrentTask();
            if (__fixtures.rebuildFailure === 'source-edited') {
                __fixtures.context.chat[40].mes = '生成期间再次修订';
                onChatContentChanged();
            }
            return '不应保存的重建结果';
        };`);
        assert.notEqual(await f.api.runLargeSummary({ operation: 'rebuild' }), true);
        assert.deepEqual(f.sandbox.__fixtures.book(), book);
        assert.deepEqual(f.executed, commands);
        assert.deepEqual(f.context.chat.map(message => message.is_system), visible);
        assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, true);
        assert.equal(f.api.state().sendLockDepth, 0);
    });
}

test('input budget warning follows connection capacity without modifying thresholds or blocking manual use', async () => {
    const f = await fixture();
    f.context.mainApi = 'openai';
    f.context.chatCompletionSettings = { openai_max_context: 32000, openai_max_tokens: 8000 };
    await f.api.evaluate('refreshBudgetWarning()');
    assert.match(f.api.evaluate('budgetWarning'), /24,000/);
    assert.equal(f.api.state().settings.threshold, 60000);
    assert.equal(f.api.evaluate('canSummarize(getContext(), false)'), true);
    f.context.chatCompletionSettings.openai_max_context = 200000;
    await f.api.evaluate('refreshBudgetWarning()');
    assert.equal(f.api.evaluate('budgetWarning'), '');
});

// 1.6.0 改了新装默认值（MoM 大总结、一次总结、压缩 10000）。旧测试按 1.5.0 的默认写成，
// 夹具默认模拟「已经在用的老用户」；测新装默认值时传 { __fresh: true }。
function legacyDefaults(savedSettings) {
    if (savedSettings?.__fresh) { const { __fresh, ...rest } = savedSettings; return rest; }
    return { promptStyle: 'traditional', inputCap: 'safe', compressTarget: 5000, keepRecent: 20, threshold: 60000, ...savedSettings };
}

async function fixture(savedSettings = {}, storageData = new Map(), extensionFolder = 'Meow-Large-Summary') {
    const integrationEvents = [];
    const notices = [];
    const writes = [];
    const executed = [];
    const savedPreferences = [];
    const controls = new Map();
    const control = () => ({ disabled: false, getAttribute: () => null, setAttribute() {}, removeAttribute() {} });
    for (const selector of ['.als-status', '.als-settings-state', '.als-instruction-depth-field', '.als-instruction-role-field', '.als-delete-round', '.als-history-select', '.als-prompt', '.als-prompt-mode', '.als-prompt-style', '.als-settings-mode', '.als-settings-style', '.als-mode-description', '.als-prompt-state', '.als-model-status', '.als-model-fetch']) controls.set(selector, control());
    for (const selector of ['.als-enabled', '.als-auto-enabled', '.als-threshold', '.als-keep', '.als-book', '.als-depth', '.als-instruction-position', '.als-instruction-depth', '.als-instruction-role', '.als-api-mode', '.als-secondary-url', '.als-secondary-key', '.als-secondary-model', '.als-secondary-settings', '.als-retain-memory', '.als-preview-box', '.als-action-context', '.als-last-operation', '.als-task-state', '.als-cancel', '.als-compact', '.als-rebuild', '.als-retry-hide', '.als-restore', '.als-undo']) controls.set(selector, control());
    const handlers = new Map();
    for (const selector of ['.als-stream-summary', '.als-live-result', '.als-live-text', '.als-incomplete-result', '.als-incomplete-text', '.als-incomplete-reason']) controls.set(selector, control());
    controls.get('.als-stream-summary').type = 'checkbox';
    controls.get('.als-history-select').value = 'all';
    const input = { id: 'send_textarea', value: '', dispatchEvent() {} };
    const send = { ...control(), id: 'send_but', closest: () => send };
    const guarded = { ...control(), id: 'option_continue' };
    const body = { dataset: {}, classList: { add() {}, remove() {} } };
    let storedBook = { entries: {} };
    let context;
    const initialContext = {
        chatId: 'chat-a', characterId: 0, groupId: null,
        characters: [{ name: '角色 A', avatar: 'a.png', chat: 'chat-a' }],
        chat: Array.from({ length: 30 }, (_, i) => ({ mes: `楼层 ${i}`, name: i % 2 ? '角色 A' : '用户', is_user: !(i % 2), is_system: false })),
        chatMetadata: {}, extensionSettings: { auto_large_summary: structuredClone(legacyDefaults(savedSettings)) },
        eventTypes: { APP_READY: 'app-ready', SETTINGS_UPDATED: 'settings-updated', WORLDINFO_SCAN_DONE: 'worldinfo-scan-done',
            WORLDINFO_ENTRIES_LOADED: 'entries-loaded',
            CHAT_COMPLETION_PROMPT_READY: 'prompt-ready', GENERATE_AFTER_DATA: 'after-data' },
        eventSource: {
            on(event, handler) { if (!handlers.has(event)) handlers.set(event, new Set()); handlers.get(event).add(handler); },
            removeListener(event, handler) { handlers.get(event)?.delete(handler); },
            async emit(event, ...args) { for (const handler of handlers.get(event) ?? []) await handler(...args); },
            makeLast() {},
        },
        saveSettingsDebounced() {}, saveMetadataDebounced() {}, async saveMetadata() {},
        getRequestHeaders: () => ({}),
        powerUserSettings: { reasoning: { prefix: '<star_cot>', suffix: '</star_cot>' } },
        stopGeneration() {},
        async updateWorldInfoList() {}, reloadWorldInfoEditor() {},
        getWorldInfoNames: () => Object.keys(storedBook.entries).length ? [context.extensionSettings.auto_large_summary.worldBookName] : [],
        async saveWorldInfo(name, data) {
            writes.push({ name, data: structuredClone(data) });
            storedBook = structuredClone(data);
        },
        async executeSlashCommandsWithOptions(command) {
            executed.push(command);
            const visibility = /^\/(hide|unhide) (\d+)-(\d+)$/.exec(command);
            if (visibility) {
                for (let i = Number(visibility[2]); i <= Math.min(Number(visibility[3]), this.chat.length - 1); i++) {
                    if (this.chat[i]) this.chat[i].is_system = visibility[1] === 'hide';
                }
            }
            return {};
        },
    };
    context = initialContext;
    const native = {
        is_send_press: false,
        isGenerating: () => false,
        async saveSettings() {
            if (context.suppressSaveConfirmation) return;
            savedPreferences.push(structuredClone(context.extensionSettings));
            await context.eventSource.emit('settings-updated');
        },
    };
    const tokenRenders = [];
    const openai = { promptManager: { render: value => tokenRenders.push(value) } };
    const regex = { getRegexedString: text => context.stripSummaryForTest ? '' : text, regex_placement: { WORLD_INFO: 5 } };
    const worldInfo = { world_names: [] };
    const sandbox = createContext({
        console: { ...console, error() {}, warn() {} }, structuredClone, setTimeout, clearTimeout, setInterval, clearInterval, URL, Response, AbortController, AbortSignal, TextDecoder,
        CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
        location: { origin: 'http://st.local' },
        localStorage: { getItem: key => storageData.get(key) ?? null, setItem: (key, value) => storageData.set(key, value), removeItem: key => storageData.delete(key) },
        crypto: { randomUUID: () => 'archive-a' },
        window: {
            dispatchEvent: event => { integrationEvents.push(event); return true; },
            confirm: () => true,
            SillyTavern: { getContext: () => context },
            toastr: Object.fromEntries(['info', 'success', 'warning', 'error', 'clear'].map(kind => [kind, (...args) => {
                const notice = { kind, args };
                notices.push(notice);
                return notice;
            }])),
        },
        document: {
            body, addEventListener() {},
            createElement: () => ({ value: '' }),
            querySelector: selector => selector === '#send_textarea' ? input : controls.get(selector),
            querySelectorAll: () => [send, guarded],
        },
        fetch: async () => new Response(JSON.stringify(storedBook)),
        __fixtures: {
            context: initialContext,
            book: () => structuredClone(storedBook),
            native,
            worldInfo,
        },
    });
    const importHostModule = async specifier => {
            assert.ok(['/script.js', '/scripts/openai.js', '/scripts/extensions/regex/engine.js', '/scripts/world-info.js', '/scripts/tokenizers.js'].includes(specifier), specifier);
            const exports = specifier === '/script.js' ? native : specifier.includes('regex/') ? regex
                : specifier === '/scripts/world-info.js' ? worldInfo
                    : specifier === '/scripts/tokenizers.js' ? { countTokensOpenAIAsync: messages => context.countForTest(messages) } : openai;
            const imported = new SyntheticModule(Object.keys(exports), function () {
                for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
            }, { context: sandbox });
            await imported.link(() => {});
            await imported.evaluate();
            return imported;
        };
    const module = new SourceTextModule(`${source}\nexport const api = {
        blockSendInput, lockSending, unlockSending, getSettings, applyEnabledState,
        onGenerationAfterCommands, onMainApiRequest, onFinalPromptData, onTemplatePreviewContext,
        assemblePrompt, countAssembledPrompt, runLargeSummary, checkAfterReply, stripReasoning, isSameArchive,
        installVisibilityCommandHooks, refreshVisibilityTokens, getSecondaryConfig, buildSecondaryRequest, fetchSecondaryModels,
        savePromptDraft, syncPromptEditor, changeMode, changePromptStyle, persistSettingsNow, saveSettingsDraft, onExtensionUpdate,
        evaluate: code => eval(code),
        state: () => ({ sendLockDepth, runInProgress, thresholdCheckInProgress, pendingGeneration, settings })
    };`, {
        context: sandbox, identifier: new URL('../index.js', import.meta.url).href,
        initializeImportMeta(meta) { meta.url = `http://st.local/scripts/extensions/third-party/${extensionFolder}/index.js`; },
        importModuleDynamically: importHostModule,
    });
    const localModules = new Map();
    await module.link(async (specifier, parent) => {
        const url = new URL(specifier, parent.identifier);
        if (!localModules.has(url.href)) localModules.set(url.href, new SourceTextModule(await readFile(url, 'utf8'), {
            context: sandbox, identifier: url.href, importModuleDynamically: importHostModule,
        }));
        return localModules.get(url.href);
    });
    await module.evaluate();
    const api = module.namespace.api;
    api.getSettings();
    api.evaluate(`ui = { querySelector: selector => document.querySelector(selector), querySelectorAll: () => [] };
        settingsDraft = Object.fromEntries(SETTING_FIELDS.map(key => [key, settings[key]]));`);
    const event = (type = 'click', value = '/hide 0-3') => {
        input.value = value;
        const state = { prevented: false, stopped: false };
        return Object.assign(state, {
            type, key: 'Enter', shiftKey: false, isComposing: false,
            target: type === 'click' ? send : type === 'submit' ? { querySelector: () => input } : input,
            preventDefault() { state.prevented = true; },
            stopImmediatePropagation() { state.stopped = true; },
        });
    };
    return {
        api, sandbox, event, input, send, guarded, body, notices, writes, executed, savedPreferences, tokenRenders, controls, handlers, integrationEvents,
        context: initialContext, setContext: next => { context = next; },
        interceptor: sandbox[manifest.generate_interceptor],
        prepareSummary({ nativeRequest = false, coverage = false } = {}) {
            api.evaluate(`ensureWorldBook = async () => __fixtures.book();
                prepareArchiveEntries = async () => true;
                verifySummaryInjection = async () => {};
                renderDirectory = async () => {};
                waitForCurrentGeneration = async () => true;`);
            // Older cases isolate persistence/transport. New coverage cases use
            // real interceptor and assembly events rather than this adapter stub.
            if (!coverage) api.evaluate('createSummaryCoverage = () => null;');
            if (!nativeRequest) api.evaluate(`requestMainApiSummary = async () => '<details><summary>大总结</summary>事件记录</details>';`);
        },
    };
}

// What one world-info scan would inject: the stored book after lightCurrentMemory.
function litUids(f, entries = f.sandbox.__fixtures.book().entries) {
    const world = f.api.state().settings.worldBookName;
    const lore = { globalLore: Object.values(entries).map(entry => ({ ...entry, world })), characterLore: [], chatLore: [], personaLore: [] };
    f.api.evaluate('lightCurrentMemory')(lore);
    return lore.globalLore.filter(entry => !entry.disable && entry.constant).map(entry => entry.uid);
}

function ownedSummaryEntry(uid, archiveId, cardKey = 'a.png') {
    return {
        uid, content: `总结正文 ${archiveId}`, constant: true, disable: false, preventRecursion: true,
        extensions: { auto_large_summary: {
            owner: 'auto_large_summary', storageVersion: 2, archiveId, cardKey, round: 1,
            records: [{ round: 1, content: `总结正文 ${archiveId}`, coveredFrom: 0, coveredTo: 5 }], coveredTo: 5,
        } },
    };
}

test('optional integration is inert until initialized and exposes only public state', async () => {
    const f = await fixture({ secondaryKey: 'private-test-key', secondaryUrl: 'https://private.example', prompt: 'private-template' });
    const api = f.sandbox.window.MeowLargeSummary;
    assert.equal(api, f.sandbox.window.MewoLargeSummary, 'legacy integration uses the same engine');
    assert.equal(api.getState().ready, false);
    assert.equal(await api.runManual(), false);
    assert.equal(await api.setEnabled(false), false);
    assert.equal(f.savedPreferences.length, 0);
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    f.api.evaluate('integrationReady = true; syncActionState()');
    const state = api.getState();
    assert.equal(state.ready, true);
    assert.ok(Object.isFrozen(state));
    assert.ok(Object.isFrozen(api));
    assert.doesNotMatch(JSON.stringify(state), /private|secondary|prompt/);
    assert.ok(f.integrationEvents.some(event => event.type === 'meow-large-summary-state' && event.detail.ready));
    const current = f.integrationEvents.filter(event => event.type === 'meow-large-summary-state');
    const legacy = f.integrationEvents.filter(event => event.type === 'mewo-large-summary-state');
    assert.equal(current.length, legacy.length);
    assert.ok(current.every((event, index) => event.detail === legacy[index].detail));
});

test('update discovery preserves both old and corrected installation folder names', async () => {
    for (const folder of ['Mewo-Large-Summary', 'Meow-Large-Summary']) {
        const f = await fixture({}, new Map(), folder);
        f.sandbox.fetch = async url => {
            assert.equal(url, '/api/extensions/discover');
            return new Response(JSON.stringify([{ name: `third-party/${folder}`, type: 'local' }]));
        };
        const installation = await f.api.evaluate('getInstalledExtension()');
        assert.equal(installation.extensionName, folder);
        assert.equal(installation.global, false);
    }
});

test('integration manual summary overrides this run only and preserves unsaved settings drafts', async () => {
    const f = await fixture({ autoEnabled: false, mode: 'incremental', prompts: { incremental: 'incremental-template', merged: 'merged-template' } });
    f.prepareSummary();
    f.api.evaluate(`integrationReady = true; settingsDraft.keepRecent = 7;
        requestMainApiSummary = async (context, prompt) => { __fixtures.usedPrompt = prompt; return 'summary result'; };`);
    const before = structuredClone(f.api.state().settings);
    assert.equal(await f.sandbox.window.MeowLargeSummary.runManual({ mode: 'merged' }), true);
    assert.equal(f.sandbox.__fixtures.usedPrompt, 'merged-template');
    // The marker index is bookkeeping for the saved entry, not a user setting.
    assert.deepEqual({ ...structuredClone(f.api.state().settings), entryIndex: undefined }, { ...before, entryIndex: undefined });
    assert.equal(f.api.evaluate('settingsDraft.keepRecent'), 7);
    assert.equal(bookEntry(f).extensions.auto_large_summary.records.at(-1).mode, 'merged');
    assert.deepEqual(f.executed, ['/hide 0-9']);
    assert.equal(f.sandbox.window.MeowLargeSummary.getState().busy, false);
});

test('integration refuses reentry and invalid operations before writes or generation', async () => {
    const f = await fixture({ autoEnabled: false });
    f.api.evaluate('integrationReady = true; runInProgress = true;');
    const api = f.sandbox.window.MeowLargeSummary;
    assert.equal(await api.runManual(), false);
    assert.equal(await api.setEnabled(true), false);
    f.api.evaluate('runInProgress = false');
    await assert.rejects(api.runManual({ mode: 'unknown' }), /mode/);
    await assert.rejects(api.runManual({ operation: 'compact', mode: 'merged' }), /mode/);
    await assert.rejects(api.runManual({ operation: 'rebuild' }), /operation/);
    await assert.rejects(api.setEnabled('false'), /布尔/);
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.equal(f.savedPreferences.length, 0);
});

test('integration shares the native manual engine and does not create a second job', async () => {
    const f = await fixture({ autoEnabled: false });
    f.prepareSummary();
    f.api.evaluate('integrationReady = true;');
    let finish;
    f.sandbox.__fixtures.wait = new Promise(resolve => { finish = resolve; });
    f.api.evaluate('requestMainApiSummary = async () => { __fixtures.requests = (__fixtures.requests ?? 0) + 1; return await __fixtures.wait; };');
    const first = f.sandbox.window.MeowLargeSummary.runManual();
    for (let i = 0; i < 20 && !f.api.state().runInProgress; i++) await Promise.resolve();
    assert.equal(f.sandbox.window.MeowLargeSummary.getState().busy, true);
    assert.equal(await f.api.runLargeSummary({ manual: true }), false);
    assert.equal(await f.sandbox.window.MeowLargeSummary.runManual(), false);
    finish('shared summary');
    assert.equal(await first, true);
    assert.deepEqual(f.executed, ['/hide 0-9']);
    assert.equal(f.sandbox.__fixtures.requests, 1);
    assert.equal(bookEntry(f).extensions.auto_large_summary.records.length, 1);
});

test('integration enable switch confirms persistence without applying unrelated drafts', async () => {
    const f = await fixture({ autoEnabled: false });
    f.api.evaluate('integrationReady = true; settingsDraft.threshold = 1234;');
    assert.equal(await f.sandbox.window.MeowLargeSummary.setEnabled(false), true);
    await f.api.evaluate('chatSyncChain');
    assert.equal(f.savedPreferences.at(-1).auto_large_summary.enabled, false);
    assert.notEqual(f.savedPreferences.at(-1).auto_large_summary.threshold, 1234);
    assert.equal(f.api.evaluate('settingsDraft.threshold'), 1234);
    f.sandbox.__fixtures.native.saveSettings = async () => { throw new Error('test write failure'); };
    assert.equal(await f.sandbox.window.MeowLargeSummary.setEnabled(false), false);
    await f.api.evaluate('chatSyncChain');
});

test('integration panel methods delegate ownership without touching running tasks', async () => {
    const f = await fixture();
    f.api.evaluate(`integrationReady = true; runInProgress = true;
        floatingPanel = { mount: container => { __fixtures.mounted = container; return true; },
            unmount: container => { __fixtures.unmounted = container; return true; } };`);
    const container = {};
    assert.equal(f.sandbox.window.MeowLargeSummary.mount(container), true);
    assert.equal(f.sandbox.__fixtures.mounted, container);
    assert.equal(f.sandbox.window.MeowLargeSummary.unmount(container), true);
    assert.equal(f.sandbox.__fixtures.unmounted, container);
    assert.equal(f.api.state().runInProgress, true);
    assert.equal(f.writes.length, 0);
    assert.equal(f.savedPreferences.length, 0);
});

test('manual mode refreshes overview message counts on a reply without starting a task', async () => {
    const f = await fixture({ autoEnabled: false });
    const detail = { textContent: '' };
    f.controls.set('.als-chat-detail', detail);
    f.context.chat.push({ mes: '新回复', name: '角色 A', is_user: false, is_system: false });
    f.api.evaluate('onMessageReceived(30, "normal")');
    assert.match(detail.textContent, /31 条消息/);
    assert.equal(f.api.state().runInProgress, false);
    assert.equal(f.api.state().pendingGeneration, null);
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
});

function overviewControls(f) {
    for (const selector of ['.als-run', '.als-hidden-count', '.als-hide-count', '.als-keep-count', '.als-summary-result', '.als-runtime-style', '.als-runtime-mode', '.als-prompt-use', '.als-prompt-context']) {
        f.controls.set(selector, { textContent: '', disabled: false });
    }
    f.api.evaluate('syncActionState()');
    return selector => f.controls.get(selector);
}

test('the current chat switches from confirmed range to saved text; recovery takes precedence over the preview', async () => {
    const f = await fixture({ autoEnabled: false });
    f.prepareSummary();
    const c = overviewControls(f);
    for (const selector of ['.als-scope', '.als-memory-result', '.als-memory-excerpt', '.als-scope-description', '.als-undo-restore']) {
        f.controls.set(selector, {});
    }
    f.controls.set('.als-next-action', { dataset: {} });
    f.api.evaluate('syncActionState()');
    assert.equal(c('.als-scope').hidden, false);
    assert.match(c('.als-scope-description').textContent, /10 条，保留 20 条/);
    assert.equal(c('.als-memory-result').hidden, true);
    f.api.evaluate("requestMainApiSummary = async () => '<details><summary>新增记忆</summary><p>钥匙已交给白露。</p></details>'");
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    assert.equal(c('.als-memory-excerpt').textContent, '钥匙已交给白露。');
    assert.equal(c('.als-memory-result').hidden, false);
    assert.equal(c('.als-scope').hidden, true);
    assert.equal(c('.als-undo-restore').hidden, false);
    assert.equal(c('.als-next-action').dataset.action, 'view-current');
    f.context.chatMetadata.auto_large_summary.pendingSummarySave = true;
    f.api.evaluate('syncActionState()');
    assert.equal(c('.als-memory-result').hidden, true);
    assert.equal(c('.als-next-action').dataset.action, 'book-check');
});

test('overview promotes repair and saved results, without executing the suggested action', async () => {
    const f = await fixture({ autoEnabled: false });
    f.prepareSummary();
    const c = overviewControls(f);
    f.controls.set('.als-next-action', { dataset: {} });
    f.controls.set('.als-auto-status', {});
    f.context.executeSlashCommandsWithOptions = async () => { throw new Error('hide unavailable'); };
    await f.api.runLargeSummary({ manual: true });
    assert.equal(c('.als-next-action').dataset.action, 'retry-hide');
    assert.equal(c('.als-run').hidden, true);
    const writes = f.writes.length;
    f.api.evaluate('syncActionState()');
    assert.equal(f.writes.length, writes);
    f.context.chatMetadata.auto_large_summary.sourceChanged = true;
    f.api.evaluate('syncActionState()');
    assert.equal(c('.als-next-action').dataset.action, 'rebuild');
    assert.match(c('.als-auto-status').textContent, /原文已改变/);
    f.context.chatMetadata.auto_large_summary.pendingSummarySave = true;
    f.api.evaluate('syncActionState()');
    assert.equal(c('.als-next-action').dataset.action, 'book-check');
});

test('editing the running template preserves other drafts and makes unsaved runtime changes explicit', async () => {
    const f = await fixture();
    f.controls.set('.als-prompt-usage', {});
    f.api.changePromptStyle('memory'); f.api.changeMode('merged');
    f.controls.get('.als-prompt').value = '另一份未保存草稿';
    f.api.evaluate('editRunningTemplate()');
    assert.equal(f.api.evaluate('promptEditorStyle'), 'traditional');
    assert.equal(f.api.evaluate('promptEditorMode'), 'incremental');
    assert.equal(f.api.evaluate('promptDrafts["memory:merged"]'), '另一份未保存草稿');
    f.api.evaluate('promptDrafts[promptDraftKey()] = "当前模板的新草稿"; syncPromptEditor()');
    assert.match(f.controls.get('.als-prompt-usage').textContent, /已保存版本.*尚未生效/);
    f.api.changePromptStyle('memory'); f.api.changeMode('merged');
    await f.api.savePromptDraft();
    assert.ok(f.notices.some(n => n.kind === 'success' && n.args[0].includes('当前仍使用 传统详述')));
});

test('a coverage failure offers ordinary retry without suggesting a rebuild', async () => {
    const f = await fixture(); f.prepareSummary();
    await f.api.evaluate('ensureArchive()');
    const c = overviewControls(f);
    f.controls.set('.als-next-action', { dataset: {} });
    f.context.chatMetadata.auto_large_summary.coverageBlocked = true;
    f.api.evaluate('syncActionState()');
    assert.equal(c('.als-next-action').hidden, true);
    assert.equal(c('.als-rebuild').hidden, true);
    assert.equal(c('.als-run').hidden, false);
    assert.equal(c('.als-run').disabled, false);
});

for (const change of ['none', 'configuration', 'during-count']) {
    test(`same-operation token comparison with ${change} changes adds no previews or model calls`, async () => {
        const f = await fixture();
        f.prepareSummary();
        f.api.evaluate(`__fixtures.previews=0; __fixtures.models=0;
            assemblePrompt=async()=>{__fixtures.previews++; return {}};
            countAssembledPrompt=async()=>__fixtures.previews===1 ? 61000 : 12300;
            requestMainApiSummary=async()=>{__fixtures.models++; return "总结正文"};`);
        if (change === 'configuration') f.api.evaluate(`requestMainApiSummary=async()=>{__fixtures.models++; getContext().chatCompletionSettings={model:'changed'}; return "总结正文"};`);
        if (change === 'during-count') f.api.evaluate(`countAssembledPrompt=async()=>{if(__fixtures.previews===2)getContext().chat[29].mes='changed'; return __fixtures.previews===1 ? 61000 : 12300};`);
        await f.api.checkAfterReply({ chatId: 'chat-a', characterId: 0, onOpen: false });
        assert.equal(f.api.evaluate('__fixtures.previews'), 2);
        assert.equal(f.api.evaluate('__fixtures.models'), 1);
        const result = f.context.chatMetadata.auto_large_summary.lastSummaryTokens;
        if (change === 'during-count') assert.equal(result, undefined);
        else {
            assert.equal(result.after, 12300);
            assert.equal(result.before, change === 'none' ? 61000 : undefined);
        }
    });
}

test('unfinished drafts survive reload, stay archive-local, flush on exit, and clear on a successful save', async () => {
    const storage = new Map();
    const f = await fixture({}, storage);
    await f.api.evaluate('ensureArchive()');
    f.api.evaluate('rememberIncompleteDraft("archive-a", "第一段", "中断"); rememberIncompleteDraft("archive-a", "第一段和第二段", "中断", {immediate:false}); flushPendingIncompleteDrafts()');
    const reloaded = await fixture({}, storage);
    await reloaded.api.evaluate('ensureArchive()');
    reloaded.api.evaluate('syncActionState()');
    assert.equal(reloaded.controls.get('.als-incomplete-text').value, '第一段和第二段');
    assert.equal(reloaded.api.evaluate('incompleteResults.get("archive-a").persisted'), true);
    reloaded.context.chatId = 'branch-with-copied-metadata';
    reloaded.api.evaluate('syncActionState()');
    assert.equal(reloaded.controls.get('.als-incomplete-result').hidden, true, 'copied branch metadata cannot reveal its parent draft before reconciliation');
    reloaded.context.chatId = 'chat-a';
    reloaded.context.chatMetadata.auto_large_summary.archiveId = 'different-archive';
    reloaded.api.evaluate('syncActionState()');
    assert.equal(reloaded.controls.get('.als-incomplete-result').hidden, true);
    reloaded.context.chatMetadata.auto_large_summary.archiveId = 'archive-a';
    reloaded.prepareSummary();
    await reloaded.api.runLargeSummary();
    assert.equal(storage.size, 0);
    assert.equal(reloaded.api.evaluate('incompleteResults.has("archive-a")'), false);
});

test('draft write and deletion failures retain text and never silently report persistence', async () => {
    const f = await fixture();
    await f.api.evaluate('ensureArchive()');
    f.sandbox.localStorage.setItem = () => { throw new Error('quota exceeded'); };
    f.api.evaluate('rememberIncompleteDraft("archive-a", "不能丢失的正文", "中断")');
    assert.equal(f.api.evaluate('incompleteResults.get("archive-a").persisted'), false);
    assert.equal(f.api.evaluate('incompleteResults.get("archive-a").content'), '不能丢失的正文');
    f.sandbox.localStorage.removeItem = () => { throw new Error('denied'); };
    assert.equal(f.api.evaluate('removeIncompleteDraft("archive-a")'), false);
    assert.equal(f.api.evaluate('incompleteResults.get("archive-a").content'), '不能丢失的正文');
    const saved = new Map();
    f.sandbox.localStorage.setItem = (key, value) => saved.set(key, value);
    f.api.evaluate('flushIncompleteDraft("archive-a")');
    assert.equal(f.api.evaluate('incompleteResults.get("archive-a").persisted'), true);
    assert.equal(JSON.parse([...saved.values()][0]).content, '不能丢失的正文');
});

test('corrupt persistent drafts remain untouched and have a recoverable storage error state', async () => {
    const storage = new Map([['meow-large-summary-unfinished-v1:archive-a', '{broken']]);
    const f = await fixture({}, storage);
    await f.api.evaluate('ensureArchive()'); f.api.evaluate('syncActionState()');
    assert.equal(f.api.evaluate('incompleteResults.get("archive-a").storageError'), true);
    assert.equal([...storage.values()][0], '{broken');
});

test('combined undo restores only this operation, retains history and makes no model call', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.context.chat[0].is_system = true;
    await f.api.runLargeSummary();
    const savedText = bookEntry(f).content;
    let confirms = 0;
    f.sandbox.window.confirm = () => { confirms++; return true; };
    f.api.evaluate('requestMainApiSummary=async()=>{throw new Error("must not generate")};');
    await f.api.evaluate('recoverLatestSummary("undo-restore")');
    const saved = bookEntry(f);
    assert.equal(confirms, 1);
    assert.equal(saved.content, '');
    assert.equal(saved.extensions.auto_large_summary.records.at(-1).content, savedText);
    assert.equal(saved.extensions.auto_large_summary.records.at(-1).undone, true);
    assert.equal(saved.extensions.auto_large_summary.lastOperation.messagesRestored, true);
    assert.equal(f.context.chat[0].is_system, true);
    assert.ok(f.context.chat.slice(1).every(message => !message.is_system));
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false);
});

test('combined undo can resume a partially failed restore after reloading without undoing twice', async () => {
    const f = await fixture(); f.prepareSummary();
    await f.api.runLargeSummary();
    f.context.executeSlashCommandsWithOptions = async () => { f.context.chat[0].is_system = false; throw new Error('restore failed'); };
    await f.api.evaluate('recoverLatestSummary("undo-restore")');
    assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.phase, 'undone');
    assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.combinedRestorePending, true);
    assert.match(f.controls.get('.als-summary-result')?.textContent ?? f.controls.get('.als-status').textContent, /原文恢复未完成/);
    const g = await fixture(); g.prepareSummary();
    g.context.chat = structuredClone(f.context.chat);
    g.context.chatMetadata = structuredClone(f.context.chatMetadata);
    await g.context.saveWorldInfo(g.api.state().settings.worldBookName, structuredClone(f.writes.at(-1).data));
    g.api.evaluate('currentSummaryEntry=Object.values(__fixtures.book().entries)[0]; reconcileArchiveMetadata(getContext().chatMetadata.auto_large_summary,currentSummaryEntry)');
    g.context.chat.push({ mes: '恢复失败后的新消息' });
    assert.equal(g.api.evaluate('canSummarize(getContext(),true)'), false, 'partial recovery blocks automatic replacement even with new messages');
    g.context.chat.pop();
    g.sandbox.window.confirm = () => { throw new Error('continuation must not reconfirm undo'); };
    await g.api.evaluate('recoverLatestSummary("undo-restore")');
    assert.deepEqual(g.executed, ['/unhide 1-9']);
    assert.equal(bookEntry(g).extensions.auto_large_summary.lastOperation.combinedRestorePending, undefined);
    assert.equal(bookEntry(g).extensions.auto_large_summary.lastOperation.messagesRestored, true);
});

test('unconfirmed combined undo waits for reconciliation and does not restore messages prematurely', async () => {
    const f = await fixture(); f.prepareSummary(); await f.api.runLargeSummary();
    const save = f.context.saveWorldInfo;
    f.context.saveWorldInfo = async (name, data) => { await save(name, data); throw new Error('write acknowledgment lost'); };
    const commands = f.executed.length;
    await f.api.evaluate('recoverLatestSummary("undo-restore")');
    assert.equal(f.executed.length, commands);
    assert.equal(f.context.chatMetadata.auto_large_summary.pendingSummarySave, true);
    assert.match(f.controls.get('.als-status').textContent, /撤销结果尚未确认/);
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false);
    f.context.saveWorldInfo = save;
    f.sandbox.__fixtures.saved = bookEntry(f);
    f.api.evaluate('reconcileArchiveMetadata(getContext().chatMetadata.auto_large_summary, __fixtures.saved); currentSummaryEntry=__fixtures.saved');
    assert.equal(f.context.chatMetadata.auto_large_summary.pendingSummarySave, undefined);
    await f.api.evaluate('recoverLatestSummary("undo-restore")');
    assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.messagesRestored, true);
    assert.ok(f.context.chat.every(message => !message.is_system));
});

for (const change of ['source', 'visibility', 'world-book', 'decline']) {
    test(`combined undo preflight preserves subsequent ${change} changes`, async () => {
        const f = await fixture(); f.prepareSummary(); await f.api.runLargeSummary();
        if (change === 'source') f.context.chat[1].mes = '用户修正';
        if (change === 'visibility') f.context.chatMetadata.auto_large_summary.visibilityEpoch = 'manual-edit';
        if (change === 'decline') f.sandbox.window.confirm = () => false;
        if (change === 'world-book') {
            const data = structuredClone(f.writes.at(-1).data); data.entries[0].content = '用户修正';
            await f.context.saveWorldInfo(f.api.state().settings.worldBookName, data);
        }
        const writes = f.writes.length, commands = f.executed.length;
        await f.api.evaluate('recoverLatestSummary("undo-restore")');
        assert.equal(f.writes.length, writes); assert.equal(f.executed.length, commands);
        assert.equal(f.api.state().sendLockDepth, 0);
    });
}

test('overview shares executor eligibility through first, repeated, restored and consecutive summaries', async () => {
    const f = await fixture({ autoEnabled: false });
    f.prepareSummary();
    const c = overviewControls(f);
    assert.equal(c('.als-run').disabled, false);
    assert.equal(c('.als-hidden-count').textContent, '0 条');
    assert.equal(c('.als-hide-count').textContent, '10 条');
    assert.equal(c('.als-keep-count').textContent, '20 条');
    await f.api.runLargeSummary(); // manual-only settings need an explicit manual request
    assert.equal(f.writes.length, 0);
    await f.api.runLargeSummary({ manual: true });
    assert.equal(c('.als-hidden-count').textContent, '10 条');
    assert.equal(c('.als-hide-count').textContent, '0 条');
    assert.equal(c('.als-run').disabled, true);
    assert.match(c('.als-summary-result').textContent, /本次新隐藏 10 条，保留原文 20 条/);
    const writes = f.writes.length;
    await f.api.runLargeSummary({ manual: true });
    assert.equal(f.writes.length, writes);
    await f.api.evaluate('recoverLatestSummary("restore")');
    assert.equal(c('.als-hidden-count').textContent, '0 条');
    assert.equal(c('.als-hide-count').textContent, '0 条');
    assert.equal(c('.als-keep-count').textContent, '30 条');
    assert.equal(c('.als-run').disabled, true, 'restoring messages does not make them new summary sources');
    assert.match(c('.als-summary-result').textContent, /已恢复/);
    f.context.chat.push({ mes: '新剧情' }, { mes: '新回复' });
    f.api.evaluate('onChatContentChanged()');
    assert.equal(c('.als-run').disabled, false);
    assert.equal(c('.als-hide-count').textContent, '12 条', 'executor re-hides restored old messages only with a new summary');
    await f.api.runLargeSummary({ manual: true });
    assert.equal(c('.als-hidden-count').textContent, '12 条');
    assert.equal(c('.als-hide-count').textContent, '0 条');
    assert.equal(c('.als-run').disabled, true);
    f.api.evaluate('reportSummaryTokenCount(getContext().chatMetadata.auto_large_summary, 12300)');
    assert.match(c('.als-status').textContent, /本次新隐藏 12 条，保留原文 20 条，当前上下文 12,300 token/);
});

for (const scenario of ['short', 'hidden', 'empty', 'partial-hidden']) {
    test(`overview and executor agree with ${scenario} old history`, async () => {
        const f = await fixture({ autoEnabled: false });
        f.prepareSummary();
        if (scenario === 'short') f.context.chat.length = 10;
        if (scenario === 'empty') f.context.chat.slice(0, 10).forEach(message => { message.mes = ' '; });
        if (scenario.includes('hidden')) f.context.chat.slice(0, scenario === 'hidden' ? 30 : 5).forEach(message => { message.is_system = true; });
        const c = overviewControls(f);
        assert.equal(c('.als-run').disabled, !['short', 'partial-hidden'].includes(scenario));
        if (scenario === 'short') assert.equal(f.api.evaluate('eligibleUncoveredRange(getContext(), {archive:{}}, false)'), null);
        const saved = await f.api.runLargeSummary({ manual: true });
        if (scenario === 'short') {
            assert.equal(saved, true);
            assert.equal(bookEntry(f).extensions.auto_large_summary.sourceEnd, 9);
            assert.equal(bookEntry(f).extensions.auto_large_summary.coveredTo, -1);
            assert.equal(c('.als-run').disabled, true);
            f.api.state().settings.keepRecent = 3;
            f.api.evaluate('syncActionState()');
            assert.equal(c('.als-run').disabled, true, 'changing the hide boundary cannot re-send the same short chat');
            f.api.state().settings.keepRecent = 20;
            f.context.chat.push({ mes: '多一条新消息' });
            f.api.evaluate('syncActionState()');
            assert.equal(c('.als-run').disabled, false);
        }
        assert.equal(f.executed.length, scenario === 'partial-hidden' ? 1 : 0);
        if (scenario === 'partial-hidden') assert.match(c('.als-summary-result').textContent, /本次新隐藏 5 条/);
        if (scenario === 'hidden') assert.equal(c('.als-keep-count').textContent, '0 条');
    });
}

test('saved summary with partially failed hide shows actual counts, retries and then permits compact alone', async () => {
    const f = await fixture({ autoEnabled: false });
    f.prepareSummary();
    const c = overviewControls(f);
    const execute = f.context.executeSlashCommandsWithOptions;
    f.context.executeSlashCommandsWithOptions = async () => {
        f.context.chat.slice(0, 3).forEach(message => { message.is_system = true; });
        throw new Error('隐藏失败');
    };
    await f.api.runLargeSummary({ manual: true });
    assert.equal(c('.als-hidden-count').textContent, '3 条');
    assert.equal(c('.als-hide-count').textContent, '7 条');
    assert.equal(c('.als-run').disabled, true);
    assert.equal(c('.als-retry-hide').disabled, false);
    assert.match(c('.als-summary-result').textContent, /总结已保存，隐藏未完成/);
    f.context.executeSlashCommandsWithOptions = execute;
    await f.api.evaluate('recoverLatestSummary("retry")');
    assert.equal(c('.als-hidden-count').textContent, '10 条');
    assert.equal(c('.als-hide-count').textContent, '0 条');
    assert.match(c('.als-summary-result').textContent, /本次新隐藏 10 条/);
    const visibility = f.context.chat.map(message => message.is_system);
    assert.equal(c('.als-compact').disabled, false);
    await f.api.runLargeSummary({ operation: 'compact' });
    assert.deepEqual(f.context.chat.map(message => message.is_system), visibility);
    assert.match(c('.als-summary-result').textContent, /仅合并已保存/);
    assert.doesNotMatch(c('.als-summary-result').textContent, /新隐藏|0 条/);
});

test('save and use persists only the selected template and runtime, retaining four drafts and settings edits', async () => {
    const f = await fixture({ autoEnabled: false });
    const c = overviewControls(f);
    f.api.evaluate(`settingsDraft.threshold = 91000; settingsDraft.keepRecent = 8;
        promptDrafts = { 'traditional:incremental': '草稿一', 'traditional:merged': '草稿二', 'memory:incremental': '草稿三', 'memory:merged': '自定义模板四 {{user}}' };`);
    f.api.changePromptStyle('memory');
    f.api.changeMode('merged');
    await f.api.savePromptDraft({ use: true });
    const saved = f.savedPreferences.at(-1).auto_large_summary;
    assert.equal(saved.mode, 'merged');
    assert.equal(saved.promptStyle, 'memory');
    assert.equal(saved.prompt, '自定义模板四 {{user}}');
    assert.equal(saved.threshold, 60000);
    assert.equal(saved.keepRecent, 20);
    assert.notEqual(saved.prompts.incremental, '草稿一');
    assert.notEqual(saved.prompts.merged, '草稿二');
    assert.notEqual(saved.memoryPrompts.incremental, '草稿三');
    assert.equal(f.api.evaluate('settingsDraft.threshold'), 91000);
    assert.equal(f.api.evaluate('Object.keys(promptDrafts).length'), 4);
    assert.equal(f.api.evaluate('settingsDraft.mode'), 'merged');
    assert.equal(c('.als-runtime-style').textContent, '结构记忆');
    const reloaded = await fixture(saved);
    assert.equal(reloaded.api.state().settings.prompt, '自定义模板四 {{user}}');
    for (const [style, mode, draft] of [['traditional', 'incremental', '草稿一'], ['traditional', 'merged', '草稿二'], ['memory', 'incremental', '草稿三']]) {
        f.api.changePromptStyle(style); f.api.changeMode(mode);
        assert.equal(c('.als-prompt').value, draft);
    }
});

test('failed save-and-use rolls back runtime, preserves drafts, and can retry an unchanged stored template', async () => {
    const f = await fixture();
    const c = overviewControls(f);
    const before = structuredClone(f.api.state().settings);
    f.api.evaluate(`settingsDraft.mode = 'merged'; settingsDraft.threshold = 95000;`);
    f.api.changePromptStyle('memory');
    f.context.suppressSaveConfirmation = true;
    c('.als-prompt').value = '失败后继续编辑';
    await f.api.savePromptDraft({ use: true });
    // The marker index is bookkeeping for the saved entry, not a user setting.
    assert.deepEqual({ ...structuredClone(f.api.state().settings), entryIndex: undefined }, { ...before, entryIndex: undefined });
    assert.equal(c('.als-prompt').value, '失败后继续编辑');
    assert.equal(f.api.evaluate('settingsDraft.mode'), 'merged');
    assert.equal(f.api.evaluate('settingsDraft.threshold'), 95000);
    assert.match(c('.als-prompt-state').textContent, /保存没有成功/);
    assert.equal(f.notices.some(notice => notice.kind === 'success'), false);
    f.context.suppressSaveConfirmation = false;
    c('.als-prompt').value = before.memoryPrompts.incremental;
    await f.api.savePromptDraft({ use: true });
    assert.equal(f.api.state().settings.promptStyle, 'memory');
    assert.equal(f.api.evaluate('settingsDraft.mode'), 'merged', 'an explicit settings mode draft is preserved');
    assert.equal(f.api.state().settings.mode, 'incremental');
});

test('turning off disables every owned entry while retaining content, history, other entries and floor visibility', async () => {
    const f = await fixture();
    const initial = { entries: {
        0: ownedSummaryEntry(0, 'archive-a'), 1: ownedSummaryEntry(1, 'archive-b', 'b.png'),
        2: { uid: 2, content: '手写内容', disable: false, constant: true },
    } };
    await f.context.saveWorldInfo('喵喵大总结世界书', initial);
    f.writes.length = 0;
    const messages = structuredClone(f.context.chat);
    f.api.applyEnabledState(false);
    await f.api.evaluate('chatSyncChain');
    await f.api.evaluate('enabledSaveChain');
    assert.equal(f.writes.length, 1);
    const saved = f.writes[0].data;
    for (const uid of [0, 1]) assert.deepEqual(saved.entries[uid], { ...initial.entries[uid], disable: true, constant: false });
    assert.deepEqual(saved.entries[2], initial.entries[2]);
    assert.deepEqual(f.context.chat, messages);
    assert.deepEqual(f.context.chatMetadata, {});
    assert.equal(f.executed.length, 0);
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.api.evaluate('disabledCleanupPending'), 0);
    assert.match(f.controls.get('.als-status').textContent, /条目已停用/);
});

test('disabled startup with unsummarized card B repairs enabled card A entries once and stays idle on later chat switches', async () => {
    const f = await fixture({ enabled: false });
    await f.context.saveWorldInfo('喵喵大总结世界书', { entries: { 0: ownedSummaryEntry(0, 'archive-a') } });
    f.writes.length = 0;
    f.context.characters.push({ name: '角色 B', avatar: 'b.png', chat: 'chat-b' });
    f.context.characterId = 1;
    f.context.chatId = 'chat-b';
    Object.assign(f.context.eventTypes, { CHAT_CHANGED: 'changed', CHAT_CREATED: 'created' });
    f.api.evaluate('renderSettings = async () => {}; restoreUpdateDraft = () => {}; initialize()');
    await f.api.evaluate('chatSyncChain');
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].data.entries[0].disable, true);
    assert.deepEqual(f.context.chatMetadata, {});
    let reads = 0;
    f.context.updateWorldInfoList = async () => { reads++; };
    await f.context.eventSource.emit('changed');
    await f.context.eventSource.emit('created');
    await f.api.evaluate('chatSyncChain');
    assert.equal(reads, 0);
    assert.equal(f.writes.length, 1);
    assert.equal(f.executed.length, 0);
});

test('cleanup never creates a missing book and never rewrites already disabled or unrelated entries', async () => {
    const f = await fixture({ enabled: false });
    await f.api.evaluate('scheduleDisabledCleanup()');
    assert.equal(f.writes.length, 0);
    const entry = { ...ownedSummaryEntry(0, 'archive-a'), constant: false, disable: true };
    await f.context.saveWorldInfo('喵喵大总结世界书', { entries: {
        0: entry, 1: { uid: 1, content: '别人写的世界书', constant: true, disable: false },
    } });
    f.writes.length = 0;
    await f.api.evaluate('scheduleDisabledCleanup()');
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
});

test('cleanup failure is reported without pretending the entry was disabled and releases controls', async () => {
    const f = await fixture({ enabled: false });
    await f.context.saveWorldInfo('喵喵大总结世界书', { entries: { 0: ownedSummaryEntry(0, 'archive-a') } });
    f.writes.length = 0;
    f.context.saveWorldInfo = async () => {}; // ST can swallow a failed server save.
    await f.api.evaluate('scheduleDisabledCleanup()');
    assert.match(f.controls.get('.als-status').textContent, /停用失败/);
    assert.ok(f.notices.some(notice => notice.kind === 'error' && notice.args[0].includes('读回确认')));
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.api.evaluate('disabledCleanupPending'), 0);
    assert.equal(f.executed.length, 0);
});

test('an old cleanup cannot deactivate a newly enabled archive after a delayed save', async () => {
    const f = await fixture();
    await f.context.saveWorldInfo('喵喵大总结世界书', { entries: {
        0: ownedSummaryEntry(0, 'archive-a'), 1: ownedSummaryEntry(1, 'archive-b', 'b.png'),
    } });
    f.writes.length = 0;
    f.api.evaluate(`activateWorldBook = async () => {}; updateWorldBookStatus = async () => {};
        assemblePrompt = async () => ({}); countAssembledPrompt = async () => 1000;`);
    const save = f.context.saveWorldInfo.bind(f.context);
    let release;
    let started;
    const saving = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    f.context.saveWorldInfo = async (...args) => {
        if (!f.api.state().settings.enabled) { started(); await gate; }
        return await save(...args);
    };
    f.api.applyEnabledState(false);
    await saving;
    f.api.applyEnabledState(true);
    assert.ok(f.api.state().sendLockDepth > 0, 'activation stays locked behind the cleanup save');
    release();
    await f.api.evaluate('enabledSaveChain');
    await new Promise(resolve => setTimeout(resolve, 0));
    await f.api.evaluate('chatSyncChain');
    // The delayed cleanup leaves every stored entry off; the re-enabled chat is still lit.
    assert.ok(Object.values(f.writes.at(-1).data.entries).every(entry => entry.disable && !entry.constant));
    assert.deepEqual(litUids(f), [0]);
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.api.evaluate('disabledCleanupPending'), 0);
});

test('re-enabling on unsummarized card B leaves every other archive disabled', async () => {
    const f = await fixture({ enabled: false });
    await f.context.saveWorldInfo('喵喵大总结世界书', { entries: { 0: ownedSummaryEntry(0, 'archive-a') } });
    await f.api.evaluate('scheduleDisabledCleanup()');
    f.context.characters.push({ name: '角色 B', avatar: 'b.png', chat: 'chat-b' });
    f.context.characterId = 1;
    f.context.chatId = 'chat-b';
    f.api.evaluate(`activateWorldBook = async () => {}; updateWorldBookStatus = async () => {};
        assemblePrompt = async () => ({}); countAssembledPrompt = async () => 1000;`);
    f.api.applyEnabledState(true);
    await f.api.evaluate('enabledSaveChain');
    await new Promise(resolve => setTimeout(resolve, 0));
    await f.api.evaluate('chatSyncChain');
    assert.equal(f.sandbox.__fixtures.book().entries[0].disable, true);
    assert.equal(f.sandbox.__fixtures.book().entries[0].constant, false);
    assert.equal(f.executed.length, 0);
});

test('pending cleanup blocks model sends until complete but native local slash commands still pass', async () => {
    const f = await fixture({ enabled: false });
    let release;
    let started;
    const reading = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    f.context.updateWorldInfoList = async () => { started(); await gate; };
    const cleanup = f.api.evaluate('scheduleDisabledCleanup()');
    await reading;
    const normal = f.event('click', '继续对话');
    f.api.blockSendInput(normal);
    assert.equal(normal.prevented, true);
    for (const command of ['/hide 0-9', '/unhide 0-9', '/echo test']) {
        const event = f.event('click', command);
        f.api.blockSendInput(event);
        assert.equal(event.prevented, false);
    }
    let aborts = 0;
    f.interceptor([], 1000, () => aborts++, 'normal');
    assert.equal(aborts, 1);
    release();
    await cleanup;
    const next = f.event('click', '继续对话');
    f.api.blockSendInput(next);
    assert.equal(next.prevented, false);
    f.interceptor([], 1000, () => aborts++, 'normal');
    assert.equal(aborts, 1);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('both custom prompt templates survive confirmed save, mode changes and a fresh page reload verbatim', async () => {
    const f = await fixture();
    const incremental = '自定义新增\n{{user}} {{getvar::测试}}\n<details><summary>大总结</summary>\n保留所有标点 `$` 和 \\ 路径\n</details>';
    const merged = '自定义合并\n<details><summary>角色表</summary>\n{{char}} 与中文🙂\n</details>';
    f.controls.get('.als-prompt').value = incremental;
    await f.api.savePromptDraft();
    f.api.changeMode('merged');
    f.controls.get('.als-prompt').value = merged;
    await f.api.savePromptDraft();
    assert.equal(f.savedPreferences.length, 2);
    assert.equal(f.api.state().settings.prompt, incremental, 'editing another mode must not change the active prompt');
    const saved = f.savedPreferences.at(-1).auto_large_summary;
    const reloaded = await fixture({ ...saved, mode: 'merged' });
    reloaded.api.getSettings();
    reloaded.api.getSettings();
    assert.equal(reloaded.api.state().settings.prompts.incremental, incremental);
    assert.equal(reloaded.api.state().settings.prompts.merged, merged);
    assert.equal(reloaded.api.state().settings.prompt, merged);
    reloaded.api.changeMode('incremental');
    assert.equal(reloaded.controls.get('.als-prompt').value, incremental);
    assert.equal(f.handlers.get('settings-updated').size, 0, 'confirmation listeners must be removed');
});

test('unconfirmed ST settings saves cannot show prompt-save success and keep the unsaved draft', async () => {
    const f = await fixture();
    const previous = f.api.state().settings.prompts.incremental;
    f.context.suppressSaveConfirmation = true;
    f.controls.get('.als-prompt').value = '需要重试的自定义提示词';
    await f.api.savePromptDraft();
    assert.equal(f.savedPreferences.length, 0);
    assert.equal(f.api.state().settings.prompts.incremental, previous);
    assert.equal(f.controls.get('.als-prompt').value, '需要重试的自定义提示词');
    assert.equal(f.notices.some(notice => notice.kind === 'success'), false);
    assert.ok(f.notices.some(notice => notice.kind === 'error' && notice.args[0].includes('保存失败')));
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.handlers.get('settings-updated').size, 0);
    f.context.suppressSaveConfirmation = false;
    await f.api.savePromptDraft();
    assert.equal(f.savedPreferences.at(-1).auto_large_summary.prompts.incremental, '需要重试的自定义提示词');
});

test('empty prompt drafts cannot replace saved templates', async () => {
    const f = await fixture();
    const previous = f.api.state().settings.prompt;
    f.controls.get('.als-prompt').value = '   \n';
    await f.api.savePromptDraft();
    assert.equal(f.api.state().settings.prompt, previous);
    assert.equal(f.savedPreferences.length, 0);
});

test('upgrading legacy settings preserves custom prompts and repairs missing templates only', async () => {
    const legacy = await fixture({ prompt: '用户原来的旧模板\n{{char}}' });
    assert.equal(legacy.api.state().settings.prompts.incremental, '用户原来的旧模板\n{{char}}');
    const partial = await fixture({ prompts: { incremental: '新模板', merged: 123 }, apiMode: 'invalid' });
    assert.equal(partial.api.state().settings.prompts.incremental, '新模板');
    assert.equal(partial.api.state().settings.prompts.merged, DEFAULT_MERGED_PROMPT);
    assert.equal(partial.api.state().settings.apiMode, 'main');
    const defaults = await fixture();
    assert.equal(defaults.api.state().settings.prompts.incremental, DEFAULT_PROMPT);
    assert.equal(defaults.api.state().settings.prompts.merged, DEFAULT_MERGED_PROMPT);
    assert.equal(defaults.api.state().settings.promptStyle, 'traditional');
});

test('both shipped styles upgrade in place and preserve an individually edited memory template', async () => {
    const preferences = {
        prompts: { incremental: PRIOR_DEFAULT_PROMPT, merged: PRIOR_DEFAULT_MERGED_PROMPT },
        memoryPrompts: { incremental: PRIOR_MEMORY_PROMPT, merged: PRIOR_MEMORY_MERGED_PROMPT },
        mode: 'merged', promptStyle: 'memory',
    };
    const f = await fixture(preferences);
    const settings = f.api.state().settings;
    for (const mode of ['incremental', 'merged']) {
        assert.equal(settings.prompts[mode], defaultPrompt('traditional', mode));
        assert.equal(settings.memoryPrompts[mode], defaultPrompt('memory', mode));
    }
    assert.equal(settings.prompt, defaultPrompt('memory', 'merged'));
    const custom = PRIOR_MEMORY_MERGED_PROMPT + '\n另记角色绰号。';
    const g = await fixture({ ...preferences, memoryPrompts: { incremental: PRIOR_MEMORY_PROMPT, merged: custom } });
    assert.equal(g.api.state().settings.prompt, custom);
    await g.api.persistSettingsNow();
    const reloaded = await fixture(g.savedPreferences.at(-1).auto_large_summary);
    assert.equal(reloaded.api.state().settings.prompt, custom);
    assert.equal(reloaded.api.state().settings.memoryPrompts.incremental, defaultPrompt('memory', 'incremental'));
});

test('both default templates use the native user macro instead of a fixed persona name', async () => {
    const f = await fixture();
    for (const template of [...Object.values(f.api.state().settings.prompts), ...Object.values(f.api.state().settings.memoryPrompts)]) {
        assert.ok(template.includes('{{user}}'));
        assert.ok(!template.includes('结城爱'));
        assert.ok(!template.includes('<user>'));
    }
});

test('previously saved named defaults migrate once, preserve whitespace, and survive persistence and reload', async () => {
    const f = await fixture();
    const defaults = structuredClone(f.api.state().settings.prompts);
    const old = Object.fromEntries(Object.entries(defaults).map(([mode, template]) => [mode, ` \r\n${template.replaceAll('{{user}}', '结城爱').replaceAll('\n', '\r\n')}\r\n `]));
    const expected = Object.fromEntries(Object.entries(old).map(([mode, template]) => [mode, template.replaceAll('结城爱', '{{user}}')]));
    f.api.state().settings.prompts = old;
    f.api.state().settings.mode = 'merged';
    let saves = 0;
    f.context.saveSettingsDebounced = () => { saves++; };
    f.api.getSettings();
    assert.equal(saves, 1);
    for (const mode of ['incremental', 'merged']) assert.equal(f.api.state().settings.prompts[mode], expected[mode]);
    assert.equal(f.api.state().settings.prompt, f.api.state().settings.prompts.merged);
    f.api.getSettings();
    assert.equal(saves, 1, 'migrated defaults must not be rewritten on every settings read');
    await f.api.persistSettingsNow();
    const reloaded = await fixture(f.savedPreferences.at(-1).auto_large_summary);
    assert.deepEqual(structuredClone(reloaded.api.state().settings.prompts), structuredClone(f.api.state().settings.prompts));
    const legacy = await fixture({ prompt: defaults.incremental.replaceAll('{{user}}', '结城爱') });
    assert.equal(legacy.api.state().settings.prompts.incremental, defaults.incremental);
});

test('default-name migration keeps customized templates unchanged even if they mention the same name', async () => {
    const defaults = await fixture();
    const incremental = defaults.api.state().settings.prompts.incremental.replaceAll('{{user}}', '结城爱') + '\n这是我修改后的自定义要求';
    const merged = '自定义角色关系：结城爱 / {{user}}\n保持原文';
    const f = await fixture({ prompts: { incremental, merged } });
    assert.equal(f.api.state().settings.prompts.incremental, incremental);
    assert.equal(f.api.state().settings.prompts.merged, merged);
});

test('saved default task openings migrate once in both modes and stay removed after reload', async () => {
    for (const named of [false, true]) {
        const f = await fixture();
        const defaults = structuredClone(f.api.state().settings.prompts);
        const previous = { incremental: PREVIOUS_DEFAULT_PROMPT, merged: PREVIOUS_DEFAULT_MERGED_PROMPT };
        const old = Object.fromEntries(Object.entries(previous).map(([mode, template]) => {
            const opening = `停止剧情，停止输出其他所有内容，开始执行**${mode === 'merged' ? '全文' : '新增'}大总结**`;
            const previous = `${opening}\n\n${named ? template.replaceAll('{{user}}', '结城爱') : template}`;
            return [mode, ` \r\n${previous.replaceAll('\n', '\r\n')}\r\n `];
        }));
        f.api.state().settings.prompts = old;
        f.api.state().settings.mode = 'merged';
        let saves = 0;
        f.context.saveSettingsDebounced = () => { saves++; };
        f.api.getSettings();
        for (const mode of ['incremental', 'merged']) {
            assert.equal(f.api.state().settings.prompts[mode], ` \r\n${defaults[mode].replaceAll('\n', '\r\n')}\r\n `);
        }
        assert.equal(f.api.state().settings.prompt, f.api.state().settings.prompts.merged);
        f.api.getSettings();
        assert.equal(saves, 1, 'one migration save, with no repeated writes');
        await f.api.persistSettingsNow();
        const reloaded = await fixture(f.savedPreferences.at(-1).auto_large_summary);
        assert.deepEqual(structuredClone(reloaded.api.state().settings.prompts), structuredClone(f.api.state().settings.prompts));
        const legacy = await fixture({ prompt: old.incremental });
        assert.equal(legacy.api.state().settings.prompt, f.api.state().settings.prompts.incremental);
    }
});

test('1.2.3 defaults migrate to the revised traditional style without selecting memory style', async () => {
    const f = await fixture({ prompts: { incremental: PREVIOUS_DEFAULT_PROMPT, merged: PREVIOUS_DEFAULT_MERGED_PROMPT } });
    assert.equal(f.api.state().settings.prompts.incremental, DEFAULT_PROMPT);
    assert.equal(f.api.state().settings.prompts.merged, DEFAULT_MERGED_PROMPT);
    assert.equal(f.api.state().settings.promptStyle, 'traditional');
    assert.equal(f.api.state().settings.prompt, DEFAULT_PROMPT);
    const legacy = await fixture({ prompt: LEGACY_DEFAULT_PROMPT });
    assert.equal(legacy.api.state().settings.prompt, DEFAULT_PROMPT);
});

test('removing default task openings leaves customized prompts and saved summary content intact', async () => {
    const defaults = await fixture();
    const incremental = `停止剧情，停止输出其他所有内容，开始执行**新增大总结**\n\n${defaults.api.state().settings.prompt}\n这是我的额外要求`;
    const merged = '停止剧情，停止输出其他所有内容，开始执行**全文大总结**\n\n只保留约定与物品。';
    const f = await fixture({ prompts: { incremental, merged } });
    assert.equal(f.api.state().settings.prompts.incremental, incremental);
    assert.equal(f.api.state().settings.prompts.merged, merged);
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
});

for (const promptStyle of ['traditional', 'memory']) test(`${promptStyle} defaults expand macros and persist the complete response in both modes`, async () => {
    for (const mode of ['incremental', 'merged']) {
        const f = await fixture({ promptStyle, mode });
        f.prepareSummary();
        const template = f.api.state().settings.prompt;
        assert.equal(template, defaultPrompt(promptStyle, mode));
        const body = '<details><summary>大总结</summary>林舟已将钥匙交给白露，白露约定明早归还。只有白露知道暗门的位置。</details>';
        let calls = 0;
        f.context.substituteParamsExtended = async text => {
            calls++;
            assert.equal(text, template);
            return text.replaceAll('{{user}}', '当前用户角色');
        };
        f.sandbox.__fixtures.capture = prompt => {
            assert.ok(prompt.includes('当前用户角色'));
            assert.ok(!prompt.includes('{{user}}'));
            assert.ok(!prompt.includes('结城爱'));
            return body;
        };
        f.api.evaluate('requestMainApiSummary = async (_context, prompt) => __fixtures.capture(prompt)');
        assert.equal(await f.api.runLargeSummary(), true);
        const entry = bookEntry(f);
        assert.equal(entry.content, body);
        assert.equal(entry.extensions.auto_large_summary.records.at(-1).content, body);
        assert.equal(calls, 1);
        assert.equal(f.api.state().settings.prompt, template);
        assert.ok(f.api.state().settings.prompt.includes('{{user}}'));
    }
});

test('four style/mode templates save separately and editor selection never switches the running template', async () => {
    const f = await fixture();
    for (const style of ['traditional', 'memory']) {
        f.api.changePromptStyle(style);
        for (const mode of ['incremental', 'merged']) {
            f.api.changeMode(mode);
            f.controls.get('.als-prompt').value = `${style}/${mode}\n{{user}} 自定义要求`;
            await f.api.savePromptDraft();
        }
    }
    assert.equal(f.api.state().settings.promptStyle, 'traditional');
    assert.equal(f.api.state().settings.mode, 'incremental');
    assert.equal(f.api.state().settings.prompt, 'traditional/incremental\n{{user}} 自定义要求');
    const reloaded = await fixture(f.savedPreferences.at(-1).auto_large_summary);
    for (const style of ['traditional', 'memory']) {
        reloaded.api.changePromptStyle(style);
        for (const mode of ['incremental', 'merged']) {
            reloaded.api.changeMode(mode);
            assert.equal(reloaded.controls.get('.als-prompt').value, `${style}/${mode}\n{{user}} 自定义要求`);
        }
    }
    reloaded.api.evaluate('scheduleChatSync = async () => {}; settingsDraft.promptStyle = "memory"; settingsDraft.mode = "merged";');
    await reloaded.api.saveSettingsDraft();
    assert.equal(reloaded.api.state().settings.prompt, 'memory/merged\n{{user}} 自定义要求');
    const again = await fixture(reloaded.savedPreferences.at(-1).auto_large_summary);
    assert.equal(again.api.state().settings.promptStyle, 'memory');
    assert.equal(again.api.state().settings.prompt, 'memory/merged\n{{user}} 自定义要求');
});

test('failed memory-template saves preserve both saved styles and retain the draft for retry', async () => {
    const f = await fixture();
    f.api.changePromptStyle('memory');
    const previous = f.api.state().settings.memoryPrompts.incremental;
    const active = f.api.state().settings.prompt;
    f.controls.get('.als-prompt').value = '结构记忆的未保存修改';
    f.context.suppressSaveConfirmation = true;
    await f.api.savePromptDraft();
    assert.equal(f.api.state().settings.memoryPrompts.incremental, previous);
    assert.equal(f.api.state().settings.prompt, active);
    f.api.changePromptStyle('traditional');
    f.api.changePromptStyle('memory');
    assert.equal(f.controls.get('.als-prompt').value, '结构记忆的未保存修改');
    f.context.suppressSaveConfirmation = false;
    await f.api.savePromptDraft();
    assert.equal(f.savedPreferences.at(-1).auto_large_summary.memoryPrompts.incremental, '结构记忆的未保存修改');
    assert.equal(f.savedPreferences.at(-1).auto_large_summary.prompt, active);
});

test('failed style activation rolls back the active prompt without erasing either template set', async () => {
    const f = await fixture({ prompts: { incremental: '传统新增', merged: '传统合并' }, memoryPrompts: { incremental: '结构新增', merged: '结构合并' } });
    f.api.evaluate('scheduleChatSync = async () => {}; settingsDraft.promptStyle = "memory";');
    f.context.suppressSaveConfirmation = true;
    await f.api.saveSettingsDraft();
    assert.equal(f.api.state().settings.promptStyle, 'traditional');
    assert.equal(f.api.state().settings.prompt, '传统新增');
    assert.equal(f.api.state().settings.memoryPrompts.incremental, '结构新增');
    assert.equal(f.api.evaluate('settingsDraft.promptStyle'), 'memory');
    f.context.suppressSaveConfirmation = false;
    await f.api.saveSettingsDraft();
    assert.equal(f.api.state().settings.prompt, '结构新增');
});

test('normal summaries and source-only compaction use the saved style, not unsaved style drafts', async () => {
    for (const style of ['traditional', 'memory']) {
        const f = await fixture({ promptStyle: style,
            prompts: { incremental: '传统新增', merged: '传统合并' },
            memoryPrompts: { incremental: '结构新增', merged: '结构合并' } });
        f.prepareSummary();
        f.api.evaluate(`settingsDraft.promptStyle = '${style === 'memory' ? 'traditional' : 'memory'}';`);
        const expected = style === 'memory' ? '结构' : '传统';
        let calls = 0;
        f.sandbox.__fixtures.capture = (prompt, options) => {
            calls++;
            assert.ok(prompt.includes(expected + (options.sourceOnly ? '合并' : '新增')));
            return `结果 ${calls}`;
        };
        f.api.evaluate('requestMainApiSummary = async (_context, prompt, options) => __fixtures.capture(prompt, options);');
        assert.equal(await f.api.runLargeSummary(), true);
        assert.equal(bookEntry(f).extensions.auto_large_summary.records.at(-1).promptStyle, style);
        assert.equal(await f.api.runLargeSummary({ operation: 'compact' }), true);
        assert.equal(calls, 2);
        assert.equal(bookEntry(f).content, '结果 2');
    }
});

test('saving or resetting ordinary settings does not replace either saved custom prompt', async () => {
    const f = await fixture({ prompts: { incremental: '增量自定义', merged: '合并自定义' } });
    f.api.evaluate(`scheduleChatSync = async () => {}; settingsDraft.keepRecent = 15; settingsDraft.mode = 'merged'`);
    await f.api.saveSettingsDraft();
    assert.equal(f.savedPreferences.at(-1).auto_large_summary.prompt, '合并自定义');
    f.api.evaluate(`settingsDraft = Object.fromEntries(SETTING_FIELDS.map(key => [key, structuredClone(DEFAULT_SETTINGS[key])]));`);
    await f.api.saveSettingsDraft();
    const saved = f.savedPreferences.at(-1).auto_large_summary;
    assert.equal(saved.prompts.incremental, '增量自定义');
    assert.equal(saved.prompts.merged, '合并自定义');
});

test('secondary URL normalization accepts base and completion URLs without duplicated paths', async () => {
    const f = await fixture();
    for (const [input, expected] of [
        ['https://example.test', 'https://example.test/v1'],
        ['https://example.test/v1/', 'https://example.test/v1'],
        ['https://example.test/v1/chat/completions', 'https://example.test/v1'],
        ['http://localhost:5000/custom/models', 'http://localhost:5000/custom'],
    ]) {
        const config = f.api.getSecondaryConfig({ secondaryUrl: input, secondaryKey: 'Bearer mock-key', secondaryModel: 'model-a' });
        assert.equal(config.url, expected);
        assert.equal(config.key, 'mock-key');
    }
    for (const url of ['', 'file:///tmp', 'javascript:alert(1)', 'https://user:pass@example.test/v1', 'https://example.test/v1?key=secret']) {
        assert.throws(() => f.api.getSecondaryConfig({ secondaryUrl: url, secondaryModel: 'model-a' }), /喵/);
    }
    assert.throws(() => f.api.getSecondaryConfig({ secondaryUrl: 'https://example.test/v1', secondaryModel: '' }), /选择副 API 模型/);
    assert.throws(() => f.api.getSecondaryConfig({ secondaryUrl: 'https://example.test/v1', secondaryKey: 'bad\nkey', secondaryModel: 'a' }), /不能换行/);
});

test('secondary payload keeps processed messages with independent defaults and excludes main credentials and tools', async () => {
    const f = await fixture();
    const original = { messages: [{ role: 'system', content: '经过 EJS 处理的环境' }, { role: 'user', content: '尾部指令' }],
        max_tokens: 4096, max_completion_tokens: 65536, max_length: 2048,
        temperature: 0.7, top_p: 0.9, frequency_penalty: 1.8, presence_penalty: 1.5, seed: 42,
        top_k: 40, min_p: 0.1, reasoning_effort: 'high', stream: true, model: 'main-model',
        reverse_proxy: 'https://main.test', proxy_password: 'main-key', custom_include_headers: 'main-secret',
        tools: [{ type: 'function' }], tool_choice: 'auto', secret_id: 'main-secret-id', custom_include_body: 'model: wrong',
        custom_prompt_post_processing: 'strict', stop: ['stop'] };
    const payload = f.api.buildSecondaryRequest(f.context, original, { url: 'https://secondary.test/v1', key: 'secondary-key', model: 'selected-model' });
    assert.deepEqual(JSON.parse(JSON.stringify(payload.messages)), original.messages);
    assert.equal(payload.chat_completion_source, 'custom');
    assert.equal(payload.model, 'selected-model');
    assert.equal(payload.stream, false);
    assert.equal(payload.max_tokens, 65536);
    for (const field of ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'seed',
        'stop', 'max_completion_tokens', 'max_length', 'top_k', 'min_p', 'reasoning_effort']) {
        assert.equal(Object.hasOwn(payload, field), false, `${field} cannot inherit the main API setting`);
    }
    assert.equal(payload.custom_prompt_post_processing, 'strict');
    assert.equal(JSON.parse(payload.custom_include_headers).Authorization, 'Bearer secondary-key');
    assert.equal(JSON.stringify(payload).includes('main-secret'), false);
    assert.equal(JSON.stringify(payload).includes('main-key'), false);
    assert.equal(payload.tools, undefined);
    assert.equal(payload.custom_include_body, undefined);
    assert.notEqual(payload.messages, original.messages);
    const keyless = f.api.buildSecondaryRequest(f.context, original, { url: 'http://local.test/v1', key: '', model: 'local' });
    assert.equal(JSON.parse(keyless.custom_include_headers).Authorization, '', 'keyless requests cannot borrow the main key');
});

test('model pulling uses ST custom backend, deduplicates IDs and leaves model selection to the user', async () => {
    const f = await fixture();
    f.api.evaluate(`Object.assign(settingsDraft, { apiMode: 'secondary', secondaryUrl: 'https://secondary.test/v1', secondaryKey: 'mock-key' })`);
    let payload;
    f.sandbox.fetch = async (url, init) => {
        assert.equal(url, '/api/backends/chat-completions/status');
        payload = JSON.parse(init.body);
        assert.ok(init.signal);
        return Response.json({ data: [{ id: 'model-z' }, { id: 'model-a' }, { id: 'model-z' }, {}] });
    };
    await f.api.fetchSecondaryModels();
    assert.equal(payload.custom_url, 'https://secondary.test/v1');
    assert.equal(JSON.parse(payload.custom_include_headers).Authorization, 'Bearer mock-key');
    assert.deepEqual(Array.from(f.api.evaluate('settingsDraft.secondaryModels')), ['model-a', 'model-z']);
    assert.equal(f.api.evaluate('settingsDraft.secondaryModel'), '');
    assert.equal(f.savedPreferences.length, 0);
    assert.equal(f.controls.get('.als-model-fetch').disabled, false);
});

test('stale model lists cannot overwrite a changed endpoint or key', async () => {
    const f = await fixture();
    f.api.evaluate(`settingsDraft.secondaryUrl = 'https://old.test/v1'`);
    f.sandbox.fetch = async () => {
        f.api.evaluate(`settingsDraft.secondaryUrl = 'https://new.test/v1'`);
        return Response.json({ data: [{ id: 'old-model' }] });
    };
    await f.api.fetchSecondaryModels();
    assert.deepEqual(Array.from(f.api.evaluate('settingsDraft.secondaryModels')), []);
    assert.equal(f.controls.get('.als-model-fetch').disabled, false);
});

for (const response of [new Response('', { status: 401 }), Response.json({ error: true }), Response.json({ data: [] })]) {
    test(`model list failure or empty response remains usable for manually entered models (${response.status ?? '200'})`, async () => {
        const f = await fixture();
        f.api.evaluate(`settingsDraft.secondaryUrl = 'https://secondary.test/v1'; settingsDraft.secondaryModel = 'manual-model'`);
        f.sandbox.fetch = async () => response;
        await f.api.fetchSecondaryModels();
        assert.equal(f.api.evaluate('settingsDraft.secondaryModel'), 'manual-model');
        assert.equal(f.controls.get('.als-model-fetch').disabled, false);
        assert.equal(f.writes.length, 0);
    });
}

test('secondary connection and chosen model persist without modifying the main API configuration', async () => {
    const f = await fixture();
    f.context.chatCompletionSettings = { custom_url: 'https://main.test/v1', model: 'main-model' };
    const original = structuredClone(f.context.chatCompletionSettings);
    f.api.evaluate(`scheduleChatSync = async () => {}; Object.assign(settingsDraft, {
        apiMode: 'secondary', secondaryUrl: 'https://secondary.test/v1/chat/completions', secondaryKey: 'mock-key',
        secondaryModel: 'chosen-model', secondaryModels: ['chosen-model'] });`);
    await f.api.saveSettingsDraft();
    const saved = f.savedPreferences.at(-1).auto_large_summary;
    const reloaded = await fixture(saved);
    assert.equal(reloaded.api.state().settings.secondaryUrl, 'https://secondary.test/v1');
    assert.equal(reloaded.api.state().settings.secondaryKey, 'mock-key');
    assert.equal(reloaded.api.state().settings.secondaryModel, 'chosen-model');
    assert.equal(reloaded.api.state().settings.apiMode, 'secondary');
    assert.deepEqual(f.context.chatCompletionSettings, original);
});

test('invalid or unconfirmed secondary settings do not replace the saved API selection', async () => {
    const f = await fixture();
    f.api.evaluate(`scheduleChatSync = async () => {}; settingsDraft.apiMode = 'secondary'`);
    await f.api.saveSettingsDraft();
    assert.equal(f.savedPreferences.length, 0);
    assert.equal(f.api.state().settings.apiMode, 'main');
    f.api.evaluate(`settingsDraft.secondaryUrl = 'https://secondary.test/v1'; settingsDraft.secondaryModel = 'manual-model'`);
    f.context.suppressSaveConfirmation = true;
    await f.api.saveSettingsDraft();
    assert.equal(f.api.state().settings.apiMode, 'main');
    assert.equal(f.api.evaluate('settingsDraft.apiMode'), 'secondary');
    assert.equal(f.api.state().sendLockDepth, 0);
});

for (const apiMode of ['secondary', 'external']) for (const mainApi of ['openai', 'kobold']) {
    test(`${apiMode} summary routes only the exact native quiet request; ${mainApi} environment and cleanup are preserved`, async () => {
        const f = await fixture({ apiMode, secondaryUrl: 'https://secondary.test/v1', secondaryKey: 'mock-key', secondaryModel: 'selected-model' });
        if (apiMode === 'external') f.sandbox.window.MeowLargeSummary.setExternalRoute({ id: 'test', label: 'test', resolve: async () => ({
            chat_completion_source: 'custom', model: 'selected-model', custom_url: 'https://secondary.test/v1',
        }) });
        f.prepareSummary({ nativeRequest: true });
        f.context.mainApi = mainApi;
        const realFetch = f.sandbox.fetch;
        let calls = 0;
        let untouched = 0;
        const body = '<details><summary>大总结</summary>副 API 正文</details>\n<details><summary>角色表</summary>角色</details>';
        const raw = `<star_cot>不保存推理</star_cot>\n${body}`;
        const controller = new AbortController();
        f.sandbox.fetch = async (url, init) => {
            if (url === '/api/backends/chat-completions/generate') {
                calls++;
                const payload = JSON.parse(init.body);
                assert.equal(payload.model, 'selected-model');
                assert.equal(payload.custom_url, 'https://secondary.test/v1');
                assert.equal(payload.stream, true);
                assert.equal(payload.max_tokens, 65536);
                assert.equal(init.signal.aborted, false);
                const prompt = payload.messages.map(message => message.content).join('\n');
                assert.ok(prompt.includes(f.api.state().settings.prompt));
                assert.equal(payload.tools, undefined);
                return new Response(JSON.stringify({ choices: [{ message: { content: raw, reasoning_content: '不抓取此字段' } }] }));
            }
            if (url === '/api/unrelated') { untouched++; return { ok: true }; }
            return realFetch(url, init);
        };
        const originalFetch = f.sandbox.fetch;
        f.context.generate = async (type, _options, dryRun) => {
            assert.equal(type, 'quiet');
            assert.equal(dryRun, false);
            f.api.onGenerationAfterCommands(type, {}, false);
            let aborted = false;
            f.interceptor([], 60000, () => { aborted = true; }, type);
            assert.equal(aborted, false);
            const payload = mainApi === 'openai'
                ? { type, messages: [{ role: 'system', content: '酒馆处理后的预设' }, { role: 'user', content: '酒馆处理后的历史' }], tools: [{}] }
                : { prompt: '酒馆处理后的文本环境', max_length: 4096 };
            if (mainApi === 'openai') f.api.onMainApiRequest(payload);
            else f.api.onFinalPromptData(payload, false);
            await f.sandbox.fetch('/api/unrelated', { body: 'unrelated' });
            const response = await f.sandbox.fetch(`/api/backends/${mainApi === 'openai' ? 'chat-completions' : 'kobold'}/generate`, { body: JSON.stringify(payload), signal: controller.signal });
            const data = await response.json();
            return mainApi === 'openai' ? data.choices[0].message.content : data.results[0].text;
        };
        assert.equal(await f.api.runLargeSummary(), true);
        assert.equal(calls, 1);
        assert.equal(untouched, 1);
        assert.equal(Object.values(f.writes[0].data.entries)[0].content, body);
        assert.equal(f.sandbox.fetch, originalFetch);
        assert.deepEqual(f.executed, ['/hide 0-9']);
        assert.equal(f.api.state().sendLockDepth, 0);
    });
}

test('external route registration is transient, validates the contract and publishes state changes without credentials', async () => {
    const f = await fixture({ apiMode: 'external' });
    const api = f.sandbox.window.MeowLargeSummary;
    assert.equal(api.getState().capabilities.externalRoute, true);
    assert.equal(api.getState().capabilities.includes('compress'), true);
    assert.equal(api.getState().externalRoute.registered, false);
    assert.match(api.getState().message, /未就绪|准备/);
    for (const bad of [undefined, {}, { id: '', label: 'x', resolve() {} }, { id: 'a', label: 'x', resolve: 1 }]) {
        assert.throws(() => api.setExternalRoute(bad), { name: 'TypeError' });
    }
    const route = { id: 'one', label: '蓝图副 API', resolve: async () => ({chat_completion_source:'custom', model:'one', secret_id:'test-only-secret'}) };
    const count = () => f.integrationEvents.filter(event => event.type === 'meow-large-summary-state').length;
    let before = count();
    assert.equal(api.setExternalRoute(route), true);
    assert.equal(count(), before + 1);
    assert.equal(api.getState().externalRoute.label, '蓝图副 API');
    before = count();
    assert.equal(api.setExternalRoute({ ...route, id: 'two' }), true);
    assert.equal(count(), before + 1);
    assert.equal(JSON.stringify(api.getState()).includes('test-only-secret'), false);
    assert.equal(f.api.state().settings.apiMode, 'external');
    before = count();
    assert.equal(api.setExternalRoute(null), true);
    assert.equal(count(), before + 1);
    assert.equal(api.getState().externalRoute.registered, false);
    assert.equal(f.api.state().settings.apiMode, 'external');
});

for (const [source, operation] of [['custom','manual'], ['custom','automatic'], ['custom','compress'], ['makersuite','manual']]) {
    test(`external ${source} ${operation} routes the verified host prompt and saves through the existing pipeline`, async () => {
        const f = await fixture({ apiMode: 'external', streamSummary: true });
        if (operation === 'compress') {
            f.api.evaluate('__fixtures.nativeSummaryRequest = requestMainApiSummary;');
            f.prepareSummary();
            f.api.evaluate('settings.apiMode = "main"');
            assert.equal(await f.api.runLargeSummary({ manual: true }), true);
            f.api.evaluate('settings.apiMode = "external"');
        }
        f.prepareSummary({ nativeRequest: true, coverage: true });
        // prepareSummary's non-native adapter may have replaced the function in the compression setup.
        if (operation === 'compress') f.api.evaluate('requestMainApiSummary = __fixtures.nativeSummaryRequest');
        const fields = source === 'custom' ? { chat_completion_source: source, model: 'external-model', custom_url:'https://external.test/v1', custom_include_headers:'{"Authorization":"Bearer fixture"}' }
            : { chat_completion_source: source, model: 'gemini-4-fixture', secret_id:'fixture-secret-id' };
        let resolutions = 0, calls = 0;
        f.sandbox.window.MeowLargeSummary.setExternalRoute({ id:'blueprint-subapi', label:'蓝图副 API', resolve: async () => {
            resolutions++;
            return {...fields, label:'线路测试', temperature:0.2, max_tokens:2048, n:5, messages:[{role:'user',content:'untrusted route prompt'}], injected:'not-allowed'};
        } });
        const baseFetch = f.sandbox.fetch;
        f.sandbox.fetch = async (url, init) => {
            if (!url.includes('/generate')) return baseFetch(url, init);
            calls++;
            assert.equal(url, '/api/backends/chat-completions/generate');
            const payload = JSON.parse(init.body);
            for (const [key, value] of Object.entries(fields)) assert.equal(payload[key], value);
            assert.equal(payload.temperature, 0.2);
            assert.equal(payload.max_tokens, 2048);
            assert.equal(payload.n, 1);
            assert.equal(payload.injected, undefined);
            assert.notEqual(payload.secret_id, 'main-secret');
            assert.ok(!init.body.includes('untrusted route prompt'));
            assert.equal(payload.custom_prompt_post_processing, source === 'makersuite' ? 'strict_tools' : 'strict');
            assert.ok(payload.messages.length);
            assert.equal(payload.stream, true);
            if (source === 'makersuite') assert.ok(payload.tools?.length, 'the existing model-specific request flow still applies');
            if (source === 'custom' && operation === 'manual') {
                const chunk = { choices: [{ delta: {content:'完整的外部线路记忆'}, finish_reason: 'stop' }] };
                return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {headers:{'content-type':'text/event-stream'}});
            }
            return Response.json({choices:[{finish_reason:'stop',message:{content:'完整的外部线路记忆'}}]});
        };
        f.context.mainApi = 'openai';
        f.context.generate = async () => {
            f.api.onGenerationAfterCommands('quiet', {}, false);
            const core = f.context.chat.filter(message => !message.is_system).map((message,index) => ({...message,index}));
            f.interceptor(core, 120000, () => assert.fail('unexpected abort'), 'quiet');
            const messages = core.map(message => ({role:message.is_user?'user':'assistant',content:message.mes}));
            await f.context.eventSource.emit('prompt-ready', {chat:messages,dryRun:false});
            const payload = {type:'quiet',model:'main-model',messages,custom_prompt_post_processing:'strict',secret_id:'main-secret'};
            f.api.onMainApiRequest(payload);
            const response = await f.sandbox.fetch('/api/backends/chat-completions/generate', {body:JSON.stringify(payload)});
            return (await response.json()).choices[0].message.content;
        };
        if (operation === 'automatic') {
            f.api.evaluate('assemblePrompt = async () => ({}); countAssembledPrompt = async () => __fixtures.book().entries[0] ? 1000 : 90000;');
            await f.api.checkAfterReply({chatId:'chat-a',characterId:0,locked:false});
        } else assert.equal(await f.api.runLargeSummary({manual:true,operation:operation==='compress'?'compress':'summary'}), true);
        assert.equal(calls, 1);
        assert.equal(resolutions, 1);
        assert.match(bookEntry(f).content, /外部线路记忆/);
        assert.deepEqual(f.executed, ['/hide 0-9']);
        assert.equal(f.sandbox.window.MeowLargeSummary.getState().externalRoute.label, '线路测试');
        assert.equal(f.api.state().sendLockDepth, 0);
    });
}

for (const failure of ['missing', 'rejected', 'invalid']) test(`external ${failure} fails closed without creating a summary or hiding history`, async () => {
    const f = await fixture({apiMode:'external'});
    f.prepareSummary({nativeRequest:true});
    if (failure !== 'missing') f.sandbox.window.MeowLargeSummary.setExternalRoute({id:'test',label:'test',resolve:async () => {
        if (failure === 'rejected') throw new Error('secret error should not surface');
        return {chat_completion_source:'custom'};
    }});
    f.context.generate = async () => assert.fail('no model call');
    assert.equal(await f.api.runLargeSummary({manual:true}), undefined);
    assert.match(f.controls.get('.als-status').textContent, /外部线路未就绪/);
    assert.doesNotMatch(f.controls.get('.als-status').textContent, /secret error/);
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.equal(f.api.state().settings.apiMode, 'external');
    assert.equal(f.api.state().sendLockDepth, 0);
});

for (const failure of ['changed-request', 'missing-history']) test(`external ${failure} blocks the actual request before sending`, async () => {
    const f = await fixture({apiMode:'external'});
    f.prepareSummary({nativeRequest:true,coverage:true});
    f.sandbox.window.MeowLargeSummary.setExternalRoute({id:'test',label:'test',resolve:async () => ({chat_completion_source:'custom',model:'test'})});
    const original = f.sandbox.fetch;
    let calls = 0;
    f.sandbox.fetch = async (url, init) => {
        if (url.includes('/generate')) calls++;
        return original(url, init);
    };
    f.context.generate = async () => {
        f.api.onGenerationAfterCommands('quiet', {}, false);
        const core = f.context.chat.map((message,index) => ({...message,index}));
        f.interceptor(core, 120000, () => assert.fail('unexpected abort'), 'quiet');
        const messages = core.slice(failure === 'missing-history' ? 25 : 0).map(message => ({role:message.is_user?'user':'assistant',content:message.mes}));
        await f.context.eventSource.emit('prompt-ready', {chat:messages,dryRun:false});
        const payload = {type:'quiet',messages};
        f.api.onMainApiRequest(payload);
        if (failure === 'changed-request') { payload.messages = [{role:'user',content:'altered'}]; payload.model = 'main'; }
        return await f.sandbox.fetch('/api/backends/chat-completions/generate', {body:JSON.stringify(payload)});
    };
    await f.api.runLargeSummary({manual:true});
    assert.equal(calls, 0);
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.equal(f.context.chatMetadata.auto_large_summary.coverageBlocked, true);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('external resolution failure during compression leaves previously saved memory and visibility untouched', async () => {
    const f = await fixture();
    f.prepareSummary();
    assert.equal(await f.api.runLargeSummary({manual:true}), true);
    const previous = JSON.stringify(f.sandbox.__fixtures.book());
    const writes = f.writes.length;
    const visibility = f.context.chat.map(message => message.is_system);
    f.api.evaluate('settings.apiMode = "external"');
    await f.api.runLargeSummary({manual:true,operation:'compress'});
    assert.match(f.controls.get('.als-status').textContent, /外部线路未就绪/);
    assert.equal(f.writes.length, writes);
    assert.equal(JSON.stringify(f.sandbox.__fixtures.book()), previous);
    assert.deepEqual(f.context.chat.map(message => message.is_system), visibility);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('external resolution can be cancelled even if the resolver never completes', async () => {
    const f = await fixture({apiMode:'external'});
    f.prepareSummary({nativeRequest:true});
    f.sandbox.window.MeowLargeSummary.setExternalRoute({id:'test',label:'test',resolve:async () => {
        f.api.evaluate('cancelCurrentTask()');
        return new Promise(() => {});
    }});
    f.context.generate = async () => assert.fail('cancelled route must not call the model');
    await f.api.runLargeSummary({manual:true});
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.equal(f.api.state().sendLockDepth, 0);
});

for (const failure of ['http', 'provider', 'empty', 'cancel']) {
    test(`secondary ${failure} failures never save or hide and restore the native request flow`, async () => {
        const f = await fixture({ apiMode: 'secondary', secondaryUrl: 'https://secondary.test/v1', secondaryModel: 'chosen' });
        f.prepareSummary({ nativeRequest: true });
        const realFetch = f.sandbox.fetch;
        f.sandbox.fetch = async (url, init) => {
            if (url !== '/api/backends/chat-completions/generate') return realFetch(url, init);
            if (failure === 'http') return new Response('{}', { status: 401 });
            if (failure === 'provider') return new Response(JSON.stringify({ error: true }));
            if (failure === 'cancel') f.api.blockSendInput(f.event('click', '/unhide 0-9999'));
            const content = failure === 'empty' ? '<star_cot>只有推理</star_cot>' : '旧档总结';
            return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
        };
        const originalFetch = f.sandbox.fetch;
        f.context.generate = async () => {
            const payload = { type: 'quiet', messages: [{ role: 'user', content: '环境' }] };
            f.api.onMainApiRequest(payload);
            return await f.sandbox.fetch('/api/backends/chat-completions/generate', { body: JSON.stringify(payload) });
        };
        await f.api.runLargeSummary();
        assert.equal(f.writes.length, 0);
        assert.equal(f.executed.length, 0);
        assert.equal(f.sandbox.fetch, originalFetch);
        assert.equal(f.api.evaluate('summaryRequest'), null);
        assert.equal(f.api.state().sendLockDepth, 0);
    });
}

test('after-summary over-threshold warning stops automatic repeats across replies and archive reopening', async () => {
    const f = await fixture();
    await f.api.evaluate('ensureArchive()');
    f.api.evaluate(`__fixtures.calls = 0; __fixtures.counts = [61000, 65000]; waitForCurrentGeneration = async () => true;
        assemblePrompt = async () => ({}); countAssembledPrompt = async () => __fixtures.counts.shift() ?? 65000;
        runLargeSummary = async () => { __fixtures.calls++; return true; };`);
    await f.api.checkAfterReply({ chatId: 'chat-a', characterId: 0, onOpen: false });
    assert.equal(f.api.evaluate('__fixtures.calls'), 1);
    assert.equal(f.context.chatMetadata.auto_large_summary.summaryStillOverThreshold, true);
    assert.equal(f.context.chatMetadata.auto_large_summary.autoTriggerArmed, false);
    assert.ok(f.notices.some(notice => notice.kind === 'warning' && notice.args[0].includes('65,000 / 60,000')));
    await f.api.checkAfterReply({ chatId: 'chat-a', characterId: 0, onOpen: false });
    await f.api.checkAfterReply({ chatId: 'chat-a', characterId: 0, onOpen: true });
    assert.equal(f.api.evaluate('__fixtures.calls'), 1);
    assert.equal(f.executed.length, 0);
    f.api.evaluate('__fixtures.counts = [10000]');
    await f.api.checkAfterReply({ chatId: 'chat-a', characterId: 0, onOpen: false });
    assert.equal(f.context.chatMetadata.auto_large_summary.summaryStillOverThreshold, false);
    assert.equal(f.context.chatMetadata.auto_large_summary.autoTriggerArmed, true);
});

test('manual summary recount reports an over-threshold result without changing saved history or issuing commands', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    const writesBeforeRecount = f.writes.length;
    f.api.evaluate('assemblePrompt = async () => ({}); countAssembledPrompt = async () => 70000');
    await f.api.refreshVisibilityTokens(f.context, undefined, { afterSummary: true });
    assert.equal(f.context.chatMetadata.auto_large_summary.summaryStillOverThreshold, true);
    assert.equal(f.writes.length, writesBeforeRecount);
    assert.deepEqual(f.executed, ['/hide 0-9']);
    assert.ok(f.notices.some(notice => notice.kind === 'warning' && notice.args[0].includes('70,000')));
});

test('a manual hide below threshold clears the pause but only recounts without generating or hiding again', async () => {
    const f = await fixture();
    await f.api.evaluate('ensureArchive()');
    f.context.chatMetadata.auto_large_summary.summaryStillOverThreshold = true;
    f.context.chatMetadata.auto_large_summary.autoTriggerArmed = false;
    await f.context.executeSlashCommandsWithOptions('/hide 0-9');
    f.api.evaluate('assemblePrompt = async () => ({}); countAssembledPrompt = async () => 10000');
    await f.api.refreshVisibilityTokens(f.context);
    assert.equal(f.context.chatMetadata.auto_large_summary.summaryStillOverThreshold, false);
    assert.equal(f.context.chatMetadata.auto_large_summary.autoTriggerArmed, true);
    assert.deepEqual(f.executed, ['/hide 0-9']);
    assert.equal(f.writes.length, 0);
});

test('a copied archive cannot inherit another character over-threshold pause', async () => {
    const f = await fixture();
    await f.api.evaluate('ensureArchive()');
    f.context.chatMetadata.auto_large_summary.summaryStillOverThreshold = true;
    f.context.characters.push({ name: '角色 B', avatar: 'b.png', chat: 'chat-b' });
    f.setContext({ ...f.context, characterId: 1, chatId: 'chat-b' });
    await f.api.evaluate('ensureArchive()');
    assert.equal(f.context.chatMetadata.auto_large_summary.summaryStillOverThreshold, false);
    assert.equal(f.context.chatMetadata.auto_large_summary.autoTriggerArmed, true);
});

test('finishing a model pull while sending is locked does not leave the model button disabled', async () => {
    const f = await fixture();
    f.api.evaluate(`settingsDraft.secondaryUrl = 'https://secondary.test/v1'`);
    let finish;
    f.sandbox.fetch = async () => await new Promise(resolve => { finish = resolve; });
    const pending = f.api.fetchSecondaryModels();
    assert.equal(f.controls.get('.als-model-fetch').disabled, true);
    f.api.lockSending();
    finish(Response.json({ data: [{ id: 'model-a' }] }));
    await pending;
    assert.equal(f.controls.get('.als-model-fetch').disabled, true);
    f.api.unlockSending();
    assert.equal(f.controls.get('.als-model-fetch').disabled, false);
});

for (const failure of [false, true]) {
    test(`secondary depth injection restores the previous extension prompt after ${failure ? 'failure' : 'success'}`, async () => {
        const f = await fixture({ apiMode: 'secondary', secondaryUrl: 'https://secondary.test/v1', secondaryModel: 'chosen', instructionPosition: 'depth', instructionDepth: 0, instructionRole: 0 });
        f.prepareSummary({ nativeRequest: true });
        const id = 'meow_large_summary_instruction';
        const previous = { value: '原来的注入' };
        f.context.extensionPrompts = { [id]: previous };
        f.context.setExtensionPrompt = (key, value, position, depth, scan, role) => {
            assert.equal(position, 1);
            assert.equal(depth, 0);
            assert.equal(role, 0);
            f.context.extensionPrompts[key] = { value };
        };
        const realFetch = f.sandbox.fetch;
        f.sandbox.fetch = async (url, init) => {
            if (url !== '/api/backends/chat-completions/generate') return realFetch(url, init);
            const payload = JSON.parse(init.body);
            assert.equal(payload.messages[0].role, 'system');
            assert.equal(payload.messages[0].content, f.api.state().settings.prompt);
            assert.equal(payload.messages.length, 2, 'depth mode must not also add a tail instruction');
            return failure ? new Response('{}', { status: 500 }) : new Response(JSON.stringify({ choices: [{ message: { content: '正确正文' } }] }));
        };
        f.context.generate = async () => {
            const payload = { type: 'quiet', messages: [{ role: 'system', content: f.context.extensionPrompts[id].value }, { role: 'user', content: '剧情' }] };
            f.api.onMainApiRequest(payload);
            const response = await f.sandbox.fetch('/api/backends/chat-completions/generate', { body: JSON.stringify(payload) });
            return (await response.json()).text;
        };
        await f.api.runLargeSummary();
        assert.equal(f.context.extensionPrompts[id], previous);
        assert.equal(f.writes.length, failure ? 0 : 2); // Summary commit, then confirmed hide completion.
        assert.equal(f.executed.length, failure ? 0 : 1);
        assert.equal(f.api.state().sendLockDepth, 0);
    });
}

test('invalid post-summary token counts cannot rearm automatic generation', async () => {
    const f = await fixture();
    await f.api.evaluate('ensureArchive()');
    f.api.evaluate(`__fixtures.counts = [61000, NaN]; waitForCurrentGeneration = async () => true;
        assemblePrompt = async () => ({}); countAssembledPrompt = async () => __fixtures.counts.shift();
        runLargeSummary = async () => true;`);
    await f.api.checkAfterReply({ chatId: 'chat-a', characterId: 0, onOpen: false });
    assert.equal(f.context.chatMetadata.auto_large_summary.autoTriggerArmed, false);
    assert.ok(f.notices.some(notice => notice.kind === 'error' && notice.args[0].includes('无效')));
});

test('a late hook rewriting the owned summary request cannot silently send it to the main API', async () => {
    const f = await fixture({ apiMode: 'secondary', secondaryUrl: 'https://secondary.test/v1', secondaryModel: 'chosen' });
    f.prepareSummary({ nativeRequest: true });
    const realFetch = f.sandbox.fetch;
    let calls = 0;
    f.sandbox.fetch = async (url, init) => {
        if (url === '/api/backends/chat-completions/generate') { calls++; return new Response('{}'); }
        return realFetch(url, init);
    };
    f.context.generate = async () => {
        const payload = { type: 'quiet', chat_completion_source: 'openai', model: 'main-model', messages: [{ role: 'user', content: '正文' }] };
        f.api.onMainApiRequest(payload);
        assert.equal(payload.chat_completion_source, 'custom');
        assert.equal(payload.model, 'chosen');
        payload.chat_completion_source = 'openai'; // Simulate a later conflicting extension hook.
        await f.sandbox.fetch('/api/backends/chat-completions/generate', { body: JSON.stringify(payload) });
    };
    await f.api.runLargeSummary();
    assert.equal(calls, 0);
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('updating waits for confirmed settings persistence, preserves the input draft, and then refreshes', async () => {
    const f = await fixture();
    const drafts = new Map();
    f.sandbox.sessionStorage = { setItem: (key, value) => drafts.set(key, value) };
    let reloads = 0;
    f.sandbox.location.reload = () => {
        assert.equal(f.savedPreferences.at(-1).auto_large_summary.enabled, false);
        reloads++;
    };
    f.input.value = '还没发送的草稿';
    f.api.applyEnabledState(false);
    await f.api.onExtensionUpdate();
    assert.equal(reloads, 1);
    assert.equal(JSON.parse([...drafts.values()][0]).text, '还没发送的草稿');
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('product notifications use meow voice while user-supplied prompts remain unchanged', async () => {
    const f = await fixture({ prompts: { incremental: '原封不动的用户提示词', merged: '用户的另一份模板' } });
    f.prepareSummary();
    await f.api.runLargeSummary();
    for (const notice of f.notices.filter(notice => notice.kind !== 'clear')) assert.match(notice.args[0], /喵/);
    assert.equal(f.api.state().settings.prompt, '原封不动的用户提示词');
    assert.match(markupSource, />meow!!<\/span>/);
    assert.equal(source.includes('>New!</span>'), false);
});

test('each newly saved summary runs one native hide from zero; manual unhide persists between rounds', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    assert.equal(f.executed.at(-1), '/hide 0-9');
    await f.context.executeSlashCommandsWithOptions('/unhide 0-9');
    assert.ok(f.context.chat.every(message => !message.is_system));
    f.context.chat.push({ mes: '新剧情', is_user: false, is_system: false, name: '角色 A' });
    await f.api.runLargeSummary();
    assert.equal(f.executed.at(-1), '/hide 0-10');
    assert.equal(f.executed.filter(command => command.startsWith('/hide ')).length, 2);
    assert.ok(f.context.chat.slice(0, 10).every(message => message.is_system));
    assert.equal(f.context.chat[10].is_system, true);
    assert.ok(f.context.chat.slice(11).every(message => !message.is_system));
});

test('manual unhide refreshes native cached tokens without triggering another summary above threshold', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    f.context.mainApi = 'openai';
    f.context.getTokenCountAsync = async prompt => Number(prompt);
    let assembled = 0;
    f.context.generate = async (_type, _options, dryRun) => {
        assert.equal(dryRun, true);
        assembled++;
        f.api.onFinalPromptData({ prompt: String(f.context.chat.filter(message => !message.is_system).length * 2500) }, true);
    };
    await f.api.refreshVisibilityTokens(f.context);
    assert.match(f.api.evaluate("ui.querySelector('.als-status').textContent"), /50,000/);
    await f.context.executeSlashCommandsWithOptions('/unhide 0-9999');
    const commands = f.executed.length;
    const writes = f.writes.length;
    await f.api.refreshVisibilityTokens(f.context);
    assert.match(f.api.evaluate("ui.querySelector('.als-status').textContent"), /75,000/);
    assert.equal(f.context.chatMetadata.auto_large_summary.lastPromptTokens, 75000);
    assert.deepEqual(f.tokenRenders, [false, false]);
    assert.equal(assembled, 2);
    assert.ok(f.context.chat.every(message => !message.is_system));
    assert.equal(f.executed.length, commands);
    assert.equal(f.writes.length, writes);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('visibility hooks preserve the native parser, arguments, receiver, result, errors and completion order', async () => {
    const f = await fixture();
    const events = [];
    const result = { pipe: 'native result' };
    const named = { name: '角色 A', _scope: {} };
    const failure = new Error('native command failed');
    const hide = { helpString: 'native help', aliases: [], async callback(...args) {
        assert.equal(this, hide);
        assert.equal(args[0], named);
        assert.equal(args[1], '0-9999');
        events.push('native saved');
        return result;
    } };
    f.context.SlashCommandParser = { commands: { hide, unhide: { callback: async () => { throw failure; } } } };
    f.context.onVisibilitySaved = context => {
        assert.equal(context, f.context);
        events.push('refresh scheduled');
    };
    f.api.evaluate('scheduleVisibilityRefresh = context => __fixtures.context.onVisibilitySaved(context)');
    f.api.installVisibilityCommandHooks();
    const callback = hide.callback;
    f.api.installVisibilityCommandHooks();
    assert.equal(hide.callback, callback, 'must not double wrap');
    assert.equal(hide.helpString, 'native help');
    assert.equal(await hide.callback(named, '0-9999'), result);
    assert.deepEqual(events, ['native saved', 'refresh scheduled']);
    await assert.rejects(f.context.SlashCommandParser.commands.unhide.callback({}, '0-9999'), error => error === failure);
});

test('plugin native hide is not treated as a manual edit and hides exactly once after saving', async () => {
    const f = await fixture();
    f.prepareSummary();
    const nativeExecute = f.context.executeSlashCommandsWithOptions.bind(f.context);
    const hide = { callback: async (_args, range) => {
        assert.equal(f.writes.length, 1, 'must save before hiding');
        return nativeExecute(`/hide ${range}`);
    } };
    f.context.SlashCommandParser = { commands: { hide } };
    f.context.executeSlashCommandsWithOptions = command => hide.callback({}, command.slice(6));
    f.api.installVisibilityCommandHooks();
    const revision = f.api.evaluate('manualVisibilityRevision');
    assert.equal(await f.api.runLargeSummary(), true);
    assert.equal(f.api.evaluate('manualVisibilityRevision'), revision);
    assert.equal(f.api.evaluate('summaryHideInProgress'), false);
    assert.deepEqual(f.executed, ['/hide 0-9']);
});

test('disabled plugin leaves native unhide alone without scheduling a recount', async () => {
    const f = await fixture({ enabled: false });
    const nativeExecute = f.context.executeSlashCommandsWithOptions.bind(f.context);
    f.context.SlashCommandParser = { commands: { unhide: { callback: async (_args, range) => nativeExecute(`/unhide ${range}`) } } };
    f.context.mainApi = 'openai';
    f.context.getTokenCountAsync = async prompt => Number(prompt);
    f.context.generate = async () => f.api.onFinalPromptData({ prompt: String(f.context.chat.filter(message => !message.is_system).length * 2500) }, true);
    await nativeExecute('/hide 0-9');
    f.api.installVisibilityCommandHooks();
    await f.context.SlashCommandParser.commands.unhide.callback({}, '0-9999');
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual(f.tokenRenders, []);
    assert.equal(f.api.evaluate('visibilityRefreshTimer'), null);
    assert.deepEqual(f.executed, ['/hide 0-9', '/unhide 0-9999']);
    assert.ok(f.context.chat.every(message => !message.is_system));
    assert.equal(f.writes.length, 0);
});

test('disabled startup and chat sync do not read books, create metadata, lock sends or run summaries', async () => {
    const f = await fixture({ enabled: false });
    f.context.updateWorldInfoList = async () => assert.fail('disabled world book read');
    f.context.generate = async () => assert.fail('disabled generation');
    await f.api.evaluate('scheduleChatSync()');
    await f.api.evaluate('syncCurrentArchive()');
    await f.api.evaluate('updateWorldBookStatus()');
    await f.api.refreshVisibilityTokens(f.context);
    assert.equal(await f.api.runLargeSummary({ manual: true }), false);
    f.api.onGenerationAfterCommands('normal', {}, false);
    assert.equal(f.api.state().pendingGeneration, null);
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.deepEqual(f.context.chatMetadata, {});
    assert.equal(f.writes.length, 0);
    assert.equal(f.notices.length, 0);
});

test('chat switch with a listed, mounted book skips the heavy world-list refresh; a miss still refreshes once', async () => {
    const f = await fixture({ autoEnabled: true });
    const name = f.api.state().settings.worldBookName;
    await f.context.saveWorldInfo(name, { entries: { 0: ownedSummaryEntry(0, 'archive-old') } });
    const option = { textContent: name, selected: true };
    const all = f.sandbox.document.querySelectorAll;
    f.sandbox.document.querySelectorAll = selector => selector === '#world_info option' ? [option] : all(selector);
    f.api.evaluate('updateWorldBookStatus = async () => {};');
    let lists = 0;
    f.context.updateWorldInfoList = async () => { lists++; };
    await f.api.evaluate('scheduleChatSync()');
    assert.equal(lists, 0, 'a normal chat switch must not download the settings bundle');
    assert.ok(!f.notices.some(notice => notice.kind === 'error'));
    assert.equal(f.api.state().sendLockDepth, 0);
    // A stale negative list must still be confirmed before deciding the book is missing.
    f.context.getWorldInfoNames = () => [];
    assert.equal(await f.api.evaluate(`hasWorldBook(getContext(), ${JSON.stringify(name)})`), false);
    assert.equal(lists, 1);
});

test('opening an automatic-summary chat only syncs memory and defers prompt counting until a reply', async () => {
    const f = await fixture({ autoEnabled: true });
    let syncs = 0;
    f.sandbox.__fixtures.sync = () => { syncs++; };
    f.api.evaluate(`syncCurrentArchive = async () => __fixtures.sync();
        assemblePrompt = async () => { throw new Error('opening a chat must not assemble a prompt'); };
        checkAfterReply = async () => { throw new Error('opening a chat must not check the threshold'); };`);
    await f.api.evaluate('scheduleChatSync()');
    assert.equal(syncs, 1);
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.ok(!f.notices.some(notice => notice.kind === 'error'));
});

test('reopening an existing chat defers historical hashing, but a summary checks history before generating', async () => {
    const f = await fixture();
    f.api.evaluate('__fixtures.activate = prepareArchiveEntries;');
    f.prepareSummary();
    assert.equal(await f.api.runLargeSummary({manual:true}), true);
    const originalBook = JSON.stringify(f.sandbox.__fixtures.book());
    const originalCommands = [...f.executed];
    f.context.chat[0].mes += ' changed while closed';
    f.api.evaluate(`prepareArchiveEntries = __fixtures.activate;
        activateWorldBook = async () => {}; updateWorldBookStatus = async () => {};
        renderDirectory = async () => {};
        __fixtures.reviews = 0; __fixtures.review = updateSourceReview;
        updateSourceReview = (...args) => { __fixtures.reviews++; return __fixtures.review(...args); };
        requestMainApiSummary = async () => { throw new Error('must not generate from stale memory'); };`);
    await f.api.evaluate('syncCurrentArchive()');
    assert.equal(f.api.evaluate('__fixtures.reviews'), 0);
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, undefined);
    f.api.evaluate('onChatContentChanged(30)');
    assert.equal(f.api.evaluate('__fixtures.reviews'), 0);
    await f.api.runLargeSummary({manual:true});
    assert.ok(f.api.evaluate('__fixtures.reviews') > 0);
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, true);
    assert.match(f.controls.get('.als-status').textContent, /已有总结对应的原文已改变/);
    assert.deepEqual(f.executed, originalCommands);
    assert.equal(JSON.stringify(f.sandbox.__fixtures.book()), originalBook);
    f.context.chat[0].mes = f.context.chat[0].mes.replace(' changed while closed', '');
    await f.api.evaluate('syncCurrentArchive({reviewSource:true})');
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, undefined);
});

test('opening a new chat disables old memory without scanning old history', async () => {
    const f = await fixture();
    await f.api.evaluate('ensureArchive()');
    const old = ownedSummaryEntry(0, 'archive-a');
    old.content = '<star_cot>old reasoning</star_cot>previous memory';
    old.extensions.auto_large_summary.records[0].content = old.content;
    await f.context.saveWorldInfo('喵喵大总结世界书', {entries:{0:old}});
    f.sandbox.crypto.randomUUID = () => 'archive-new';
    f.setContext({...f.context,chatId:'new-chat',chat:[{mes:'opening',is_system:false}],chatMetadata:{}});
    f.api.evaluate(`activateWorldBook = async () => {}; updateWorldBookStatus = async () => {};
        updateSourceReview = () => { throw new Error('new chat must not inspect old source'); };`);
    const writes = f.writes.length;
    await f.api.evaluate('syncCurrentArchive()');
    assert.equal(f.writes.length, writes, 'a chat switch never rewrites the book');
    assert.deepEqual(litUids(f), [], 'the old chat memory is not injected into the new chat');
    assert.equal(f.sandbox.__fixtures.book().entries[0].content, old.content, 'unrelated maintenance is deferred');
    f.api.evaluate('onChatContentChanged(0)');
});

test('turning off invalidates an already queued chat sync and releases its lock', async () => {
    const f = await fixture();
    f.api.evaluate('syncCurrentArchive = async () => { throw new Error("should not sync"); }');
    const queued = f.api.evaluate('scheduleChatSync()');
    f.api.applyEnabledState(false);
    await queued;
    await f.api.evaluate('enabledSaveChain');
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.deepEqual(f.context.chatMetadata, {});
    assert.match(f.controls.get('.als-status').textContent, /插件已关闭/);
    assert.ok(!f.notices.some(notice => notice.kind === 'error'));
});

test('turning off during a book read prevents archive activation and further counting', async () => {
    const f = await fixture();
    f.api.evaluate(`prepareWorldBook = async () => { applyEnabledState(false); return { entries: {} }; };
        prepareArchiveEntries = async () => { throw new Error('disabled activation'); };
        assemblePrompt = async () => { throw new Error('disabled count'); };`);
    await f.api.evaluate('scheduleChatSync()');
    await f.api.evaluate('enabledSaveChain');
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.writes.length, 0);
    assert.ok(!f.notices.some(notice => notice.kind === 'error'));
});

test('hooks installed while enabled bypass all plugin observation after it is disabled', async () => {
    const f = await fixture();
    let calls = 0;
    f.context.SlashCommandParser = { commands: { hide: { callback: async () => { calls++; return 'native'; } } } };
    f.api.installVisibilityCommandHooks();
    f.api.applyEnabledState(false);
    await f.api.evaluate('enabledSaveChain');
    const revision = f.api.evaluate('manualVisibilityRevision');
    assert.equal(await f.context.SlashCommandParser.commands.hide.callback(), 'native');
    f.api.blockSendInput(f.event());
    assert.equal(calls, 1);
    assert.equal(f.api.evaluate('manualVisibilityRevision'), revision);
    assert.equal(f.api.evaluate('visibilityRefreshTimer'), null);
    f.api.lockSending();
    let aborts = 0;
    f.interceptor([], 60000, () => aborts++, 'normal');
    assert.equal(aborts, 0);
    f.api.unlockSending();
});

test('turning off cancels a pending visibility preview before it counts or writes', async () => {
    const f = await fixture();
    f.api.evaluate(`assemblePrompt = async () => { applyEnabledState(false); return {}; };
        countAssembledPrompt = async () => { throw new Error('disabled token count'); };`);
    await f.api.refreshVisibilityTokens(f.context);
    await f.api.evaluate('enabledSaveChain');
    assert.equal(f.tokenRenders.length, 0);
    assert.deepEqual(f.context.chatMetadata, {});
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('disabled initialization and chat/reply events leave chat and world books untouched', async () => {
    const f = await fixture({ enabled: false });
    Object.assign(f.context.eventTypes, {
        GENERATION_STARTED: 'start', GENERATION_AFTER_COMMANDS: 'commands', GENERATE_AFTER_DATA: 'data',
        CHAT_COMPLETION_SETTINGS_READY: 'ready', MESSAGE_RECEIVED: 'received', GENERATION_ENDED: 'end',
        CHAT_CHANGED: 'changed', CHAT_CREATED: 'created',
    });
    let reads = 0;
    f.context.updateWorldInfoList = async () => { reads++; };
    f.api.evaluate('renderSettings = async () => {}; restoreUpdateDraft = () => {}; initialize()');
    await f.api.evaluate('chatSyncChain');
    assert.equal(reads, 1, 'startup only checks for leftover entries once');
    f.context.updateWorldInfoList = async () => assert.fail('disabled automatic read');
    for (const event of ['changed', 'created', 'start', 'commands', 'received', 'end']) await f.context.eventSource.emit(event, 'normal');
    await f.api.evaluate('chatSyncChain');
    assert.equal(f.api.state().pendingGeneration, null);
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.writes.length, 0);
    assert.deepEqual(f.context.chatMetadata, {});
    assert.equal(f.notices.length, 0);
});

test('disabled configuration saves prompts and cleans old book state only when the name changes', async () => {
    const f = await fixture({ enabled: false });
    f.api.evaluate('settingsDraft.worldBookName = "新的世界书名字"');
    await f.api.saveSettingsDraft();
    await f.api.evaluate('chatSyncChain');
    f.controls.get('.als-prompt').value = '长期保存的自定义模板';
    await f.api.savePromptDraft();
    const reloaded = await fixture(f.savedPreferences.at(-1).auto_large_summary);
    assert.equal(reloaded.api.state().settings.enabled, false);
    assert.equal(reloaded.api.state().settings.worldBookName, '新的世界书名字');
    assert.equal(reloaded.api.state().settings.prompt, '长期保存的自定义模板');
    assert.equal(f.writes.length, 0);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('disabled plugin makes no automatic model fetch and cancels an older model request', async () => {
    const f = await fixture();
    f.api.evaluate('settingsDraft.secondaryUrl = "https://example.com/v1"');
    let requests = 0;
    let resolveRequest;
    f.sandbox.fetch = () => { requests++; return new Promise(resolve => { resolveRequest = resolve; }); };
    const request = f.api.fetchSecondaryModels({ silent: true });
    f.api.applyEnabledState(false);
    resolveRequest(Response.json({ data: [{ id: 'stale-model' }] }));
    await request;
    await f.api.fetchSecondaryModels({ silent: true });
    await f.api.evaluate('enabledSaveChain');
    assert.equal(requests, 1);
    assert.deepEqual(Array.from(f.api.evaluate('settingsDraft.secondaryModels')), []);
    assert.equal(f.controls.get('.als-model-fetch').disabled, false);
});

test('automatic update checks stay idle when disabled while explicit update checks remain available', async () => {
    const f = await fixture({ enabled: false });
    f.controls.set('.als-update-status', { textContent: '' });
    f.controls.set('.als-update-check', { disabled: false });
    let checks = 0;
    f.sandbox.__fixtures.updateCheck = () => { checks++; return { isUpToDate: true }; };
    f.api.evaluate(`getInstalledExtension = async () => ({});
        extensionApi = async () => __fixtures.updateCheck(); renderUpdateNotice = () => {};`);
    await f.api.evaluate('checkForUpdate({ silent: true })');
    assert.equal(checks, 0);
    await f.api.evaluate('checkForUpdate()');
    assert.equal(checks, 1);
    assert.match(f.controls.get('.als-update-status').textContent, /最新版本/);
    f.api.evaluate('settings.enabled = true; getInstalledExtension = async () => { applyEnabledState(false); return {}; }');
    await f.api.evaluate('checkForUpdate({ silent: true })');
    await f.api.evaluate('enabledSaveChain');
    assert.equal(checks, 1);
    assert.match(f.controls.get('.als-update-status').textContent, /插件已关闭/);
    assert.equal(f.controls.get('.als-update-check').disabled, false);
});

test('turning off also cancels manual summaries without saving or hiding', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.api.evaluate(`requestMainApiSummary = async () => { applyEnabledState(false); return '正文'; };`);
    await f.api.runLargeSummary({ manual: true });
    await f.api.evaluate('enabledSaveChain');
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('enabling immediately resumes archive sync and persists the enabled setting', async () => {
    const f = await fixture({ enabled: false });
    let synced = 0;
    f.sandbox.__fixtures.sync = () => { synced++; };
    f.api.evaluate('scheduleChatSync = async () => __fixtures.sync()');
    f.api.applyEnabledState(true);
    await f.api.evaluate('enabledSaveChain');
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(synced, 1);
    assert.equal(f.savedPreferences.at(-1).auto_large_summary.enabled, true);
});

test('model dropdown keeps the saved selection, supports custom IDs and never selects the first model automatically', async () => {
    const f = await fixture();
    const select = { value: '', replaceChildren(...options) { this.options = options; } };
    const manualField = { hidden: true };
    f.controls.set('.als-model-select', select);
    f.controls.set('.als-model-manual-field', manualField);
    f.api.evaluate('settingsDraft.secondaryModels = ["org/long-model-a", "org/model-b"]; settingsDraft.secondaryModel = ""; renderModelOptions()');
    assert.equal(select.value, '');
    assert.equal(select.options[1].textContent, 'org/long-model-a');
    assert.equal(manualField.hidden, true);
    f.api.evaluate('selectSecondaryModel("1")');
    assert.equal(f.api.evaluate('settingsDraft.secondaryModel'), 'org/model-b');
    assert.equal(f.controls.get('.als-secondary-model').value, 'org/model-b');
    f.api.evaluate('renderModelOptions()');
    assert.equal(select.value, '1');
    f.api.evaluate('selectSecondaryModel("manual")');
    assert.equal(manualField.hidden, false);
    f.api.evaluate('settingsDraft.secondaryModel = "custom/model-not-listed"; renderModelOptions()');
    assert.equal(select.value, 'manual');
    assert.equal(manualField.hidden, false);
    assert.equal(f.api.evaluate('settingsDraft.secondaryModel'), 'custom/model-not-listed');
});

test('mobile model markup uses a select with separate manual input and directory refresh has a fixed horizontal column', () => {
    assert.ok(!source.includes('<datalist'));
    assert.match(markupSource, /<select class="text_pole als-model-select"/);
    assert.match(markupSource, /als-model-manual-field/);
    assert.ok(!source.includes('喵喵设置'));
    assert.ok(!source.includes('总结小窝'));
    assert.match(stylesheet, /\.als-directory-heading\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\) auto/s);
    assert.match(stylesheet, /\.als-settings \.als-directory-refresh\s*\{[^}]*white-space: nowrap !important/s);
    assert.match(stylesheet, /@media \(max-width: 600px\)/);
});

test('manual commands still execute during a token preview and invalidate that preview', async () => {
    const f = await fixture();
    const nativeExecute = f.context.executeSlashCommandsWithOptions.bind(f.context);
    f.context.SlashCommandParser = { commands: { unhide: { callback: async (_args, range) => nativeExecute(`/unhide ${range}`) } } };
    f.api.evaluate('scheduleVisibilityRefresh = () => { visibilityRefreshRevision++; }');
    f.api.installVisibilityCommandHooks();
    await nativeExecute('/hide 0-9999');
    f.context.mainApi = 'openai';
    f.context.getTokenCountAsync = async () => 1000;
    f.context.generate = async () => {
        assert.equal(f.api.evaluate('requestPreview'), true);
        await f.context.SlashCommandParser.commands.unhide.callback({}, '0-9999');
        f.api.onFinalPromptData({ prompt: 'outdated prompt' }, true);
    };
    await f.api.refreshVisibilityTokens(f.context);
    assert.ok(f.context.chat.every(message => !message.is_system));
    assert.deepEqual(f.tokenRenders, []);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('visibility refresh failures release the lock and never change floors or repeat commands', async () => {
    const f = await fixture();
    await f.context.executeSlashCommandsWithOptions('/hide 0-9999');
    f.context.generate = async () => { throw new Error('preview unavailable'); };
    await f.api.refreshVisibilityTokens(f.context);
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.api.evaluate('requestPreview'), false);
    assert.ok(f.context.chat.every(message => message.is_system));
    assert.deepEqual(f.executed, ['/hide 0-9999']);
    assert.match(f.api.evaluate("ui.querySelector('.als-status').textContent"), /token 刷新失败/);
});

test('switching archives or receiving a newer command during recount discards outdated counts', async () => {
    for (const action of ['switch', 'new-command']) {
        const f = await fixture();
        f.context.mainApi = 'openai';
        f.context.getTokenCountAsync = async () => 75000;
        f.context.generate = async () => {
            f.api.onFinalPromptData({ prompt: 'preview' }, true);
            if (action === 'switch') f.setContext({ ...f.context, chatId: 'chat-b', chat: [] });
            else f.api.evaluate('visibilityRefreshRevision++');
        };
        await f.api.refreshVisibilityTokens(f.context);
        assert.deepEqual(f.tokenRenders, []);
        assert.equal(f.api.state().sendLockDepth, 0);
        assert.equal(f.executed.length, 0);
    }
});

test('floor 666 example runs hide 0-646 once and manual unhide restores every floor', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.context.chat = Array.from({ length: 667 }, (_, i) => ({ mes: `楼层 ${i}`, is_user: false, is_system: false }));
    await f.api.runLargeSummary();
    assert.deepEqual(f.executed, ['/hide 0-646']);
    await f.context.executeSlashCommandsWithOptions('/unhide 0-9999');
    assert.ok(f.context.chat.every(message => !message.is_system));
    await f.api.runLargeSummary();
    assert.deepEqual(f.executed, ['/hide 0-646', '/unhide 0-9999']);
});

test('hide 0-9999 stays hidden through idle sync and another attempted summary', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    await f.context.executeSlashCommandsWithOptions('/hide 0-9999');
    const commands = f.executed.length;
    f.api.evaluate(`prepareWorldBook = async () => __fixtures.book(); updateWorldBookStatus = async () => {};`);
    await f.api.evaluate('syncCurrentArchive()');
    await f.api.runLargeSummary();
    assert.equal(f.executed.length, commands);
    assert.ok(f.context.chat.every(message => message.is_system));
    // Even with newer visible replies, the old covered range stays hidden;
    // an entirely hidden candidate range is never re-summarized.
    f.context.chat.push({ mes: '新回复', is_user: false, is_system: false, name: '角色 A' });
    await f.api.runLargeSummary();
    assert.equal(f.executed.length, commands);
    assert.ok(f.context.chat.slice(0, 30).every(message => message.is_system));
});

test('unhide 0-9999 persists through syncing, a keepRecent change, and token checking', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    await f.context.executeSlashCommandsWithOptions('/unhide 0-9999');
    const flags = f.context.chat.map(message => message.is_system);
    const commands = f.executed.length;
    f.api.state().settings.keepRecent = 10;
    f.api.evaluate(`prepareWorldBook = async () => __fixtures.book(); updateWorldBookStatus = async () => {};
        assemblePrompt = async () => ({}); countAssembledPrompt = async () => 1000;`);
    await f.api.evaluate('syncCurrentArchive()');
    await f.api.checkAfterReply({ chatId: 'chat-a', characterId: 0, onOpen: true, locked: false });
    assert.deepEqual(f.context.chat.map(message => message.is_system), flags);
    assert.equal(f.executed.length, commands);
});

test('manual visibility command intent cancels an in-flight summary without consuming the command', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.context.manualCommandForTest = () => {
        const event = f.event('click', '/unhide 0-9999');
        f.api.blockSendInput(event);
        assert.equal(event.prevented, false);
    };
    f.api.evaluate(`requestMainApiSummary = async () => {
        __fixtures.context.manualCommandForTest(); return '正文';
    };`);
    await f.api.runLargeSummary();
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.ok(f.context.chat.every(message => !message.is_system));
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('token assembly cannot repeat template visibility commands, even when preview fails', async () => {
    for (const fail of [false, true]) {
        const f = await fixture();
        f.context.getTokenCountAsync = async () => 1000;
        let executions = 0;
        f.context.generate = async (_type, _options, dryRun) => {
            assert.equal(dryRun, true);
            const environment = { execute: () => {
                executions++;
                // A template that maintains "latest 20" must not run on a
                // read-only token preview after the user's /hide 0-9999.
                for (const message of f.context.chat.slice(-20)) message.is_system = false;
            } };
            f.api.onTemplatePreviewContext(environment);
            await environment.execute('/unhide');
            if (fail) throw new Error('preview failed');
            f.api.onFinalPromptData({ prompt: 'processed prompt' }, true);
        };
        await f.context.executeSlashCommandsWithOptions('/hide 0-9999');
        if (fail) await assert.rejects(f.api.assemblePrompt(f.context), /preview failed/);
        else {
            const data = await f.api.assemblePrompt(f.context);
            assert.equal(await f.api.countAssembledPrompt(f.context, data), 1000);
        }
        assert.equal(executions, 0);
        assert.ok(f.context.chat.every(message => message.is_system));
        assert.equal(f.api.evaluate('requestPreview'), false);
        // Actual native generation processing still has its normal execute.
        const realEnvironment = { execute: () => executions++ };
        f.api.onTemplatePreviewContext(realEnvironment);
        realEnvironment.execute('/echo actual');
        assert.equal(executions, 1);
    }
});

test('all slash commands reach native parsing with the plugin enabled, disabled, or locked', async () => {
    const f = await fixture();
    for (const enabled of [true, false]) {
        f.api.state().settings.enabled = enabled;
        for (const locked of [false, true]) {
            if (locked) f.api.lockSending();
            for (const command of ['/hide 0-3', '/unhide 0-3', '/echo hello', '/setvar key=x value', '/hide name="角色 A" 0-5 | /echo done', '/hide {{getvar::range}}', '/run {: /echo ok :}', '/echo one\n/echo two']) {
                for (const type of ['click', 'keydown', 'submit']) {
                    const event = f.event(type, command);
                    f.api.blockSendInput(event);
                    assert.equal(event.prevented, false, `${enabled}/${locked}/${type}: ${command}`);
                    assert.equal(event.stopped, false);
                    assert.equal(f.input.value, command);
                }
            }
            if (locked) f.api.unlockSending();
        }
    }
    assert.equal(f.executed.length, 0, 'plugin must not replace the native slash executor');
});

test('ordinary sends lock only during processing; composing and Shift+Enter remain usable', async () => {
    const f = await fixture();
    const idle = f.event('click', '继续对话');
    f.api.blockSendInput(idle);
    assert.equal(idle.prevented, false);
    f.api.lockSending();
    for (const type of ['click', 'keydown', 'submit']) {
        const event = f.event(type, '继续对话');
        f.api.blockSendInput(event);
        assert.equal(event.prevented, true);
    }
    for (const key of ['shiftKey', 'isComposing']) {
        const event = f.event('keydown', '正在编辑');
        event[key] = true;
        f.api.blockSendInput(event);
        assert.equal(event.prevented, false);
    }
    f.api.unlockSending();
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('nested locks restore controls without touching ST native send/busy state', async () => {
    const f = await fixture();
    f.send.disabled = true; // A native generation can own this state.
    f.body.dataset.generating = 'true';
    f.api.lockSending();
    f.api.lockSending();
    f.api.unlockSending();
    assert.equal(f.guarded.disabled, true);
    f.api.unlockSending();
    assert.equal(f.guarded.disabled, false);
    assert.equal(f.send.disabled, true);
    assert.equal(f.body.dataset.generating, 'true');
});

test('generation event returns synchronously even while locked; interceptor aborts model calls', async () => {
    const f = await fixture();
    assert.equal(typeof f.interceptor, 'function');
    f.api.lockSending();
    assert.equal(f.api.onGenerationAfterCommands('normal', {}, false), undefined);
    assert.equal(f.api.onGenerationAfterCommands('quiet', {}, false), undefined);
    let aborted = 0;
    f.interceptor([], 60000, immediate => { assert.equal(immediate, true); aborted++; }, 'normal');
    assert.equal(aborted, 1);
    f.api.unlockSending();
    f.interceptor([], 60000, () => aborted++, 'normal');
    assert.equal(aborted, 1);
});

test('only the summary quiet generation gets a single interceptor bypass; cancelled requests abort', async () => {
    const f = await fixture();
    f.api.lockSending();
    f.api.evaluate(`summaryRequest = { afterCommands: true };`);
    f.api.onGenerationAfterCommands('quiet', {}, false);
    let aborted = 0;
    f.interceptor([], 60000, () => aborted++, 'quiet');
    assert.equal(aborted, 0);
    f.interceptor([], 60000, () => aborted++, 'quiet');
    assert.equal(aborted, 1);
    f.api.evaluate(`summaryRequest.interceptorPending = true; activeRun = { cancelled: true };`);
    f.interceptor([], 60000, () => aborted++, 'quiet');
    assert.equal(aborted, 2);
});

test('enable changes save immediately; fast toggles persist false and reload preserves false', async () => {
    const f = await fixture();
    f.api.evaluate('scheduleChatSync = async () => {}; settingsDraft.threshold = 12345;');
    f.api.applyEnabledState(false);
    f.api.applyEnabledState(true);
    f.api.applyEnabledState(false);
    await f.api.evaluate('enabledSaveChain');
    assert.equal(f.savedPreferences.at(-1).auto_large_summary.enabled, false);
    assert.equal(f.savedPreferences.at(-1).auto_large_summary.threshold, 60000, 'unrelated drafts must not be applied');
    const reloaded = await fixture(f.savedPreferences.at(-1).auto_large_summary);
    assert.equal(reloaded.api.state().settings.enabled, false);
});

test('configured reasoning wrappers are removed while both summary details are preserved', async () => {
    const f = await fixture();
    const body = '<details><summary>大总结</summary>事件</details>\n<details><summary>角色表</summary>角色</details>';
    assert.equal(f.api.stripReasoning(`<star_cot>推理文本</star_cot>\n${body}`), body);
    assert.equal(f.api.stripReasoning('<star_cot>只有推理</star_cot>'), '');
});

test('automatic summary displays progress/success, verifies save, then hides and releases lock', async () => {
    const f = await fixture();
    f.prepareSummary();
    assert.equal(await f.api.runLargeSummary(), true);
    const entry = Object.values(f.writes[0].data.entries)[0];
    assert.equal(entry.preventRecursion, true);
    assert.equal(entry.constant, false, 'stored entries stay off; each scan lights the current one');
    assert.equal(entry.disable, true);
    assert.equal(f.executed[0], '/hide 0-9');
    assert.ok(f.notices.some(n => n.kind === 'info' && n.args[0].includes('正在大总结中') && n.args[2].timeOut > 0));
    assert.ok(f.notices.some(n => n.kind === 'success' && n.args[0].includes('本次新隐藏 10 条')));
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.api.state().runInProgress, false);
});

test('second incremental summary appends to the first entry and keeps history', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    f.context.chat.push({ mes: '新增剧情', name: '角色 A', is_user: false, is_system: false });
    await f.api.runLargeSummary();
    const entries = Object.values(f.writes.at(-1).data.entries);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].extensions.auto_large_summary.records.length, 2);
    assert.equal(entries[0].content.split('事件记录').length - 1, 2);
});

test('merged summary replaces the injected body and retains both rounds', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    f.api.state().settings.mode = 'merged';
    f.context.chat.push({ mes: '新增剧情', name: '角色 A', is_user: false, is_system: false });
    f.api.evaluate(`requestMainApiSummary = async () => '合并后的正文';`);
    await f.api.runLargeSummary();
    const entry = Object.values(f.writes.at(-1).data.entries)[0];
    assert.equal(entry.content, '合并后的正文');
    assert.equal(entry.extensions.auto_large_summary.records.length, 2);
});

for (const failure of ['empty', 'api', 'save', 'readback', 'hide']) {
    test(`${failure} failure notifies, releases the lock, and respects save-before-hide`, async () => {
        const f = await fixture();
        f.prepareSummary();
        if (failure === 'empty') f.api.evaluate(`requestMainApiSummary = async () => '';`);
        if (failure === 'api') f.api.evaluate(`requestMainApiSummary = async () => { throw new Error('API failed'); };`);
        if (failure === 'save') f.context.saveWorldInfo = async () => { throw new Error('save failed'); };
        if (failure === 'readback') f.sandbox.fetch = async () => Response.json({ entries: {} });
        if (failure === 'hide') f.context.executeSlashCommandsWithOptions = async () => { throw new Error('hide failed'); };
        await f.api.runLargeSummary();
        assert.ok(f.notices.some(n => n.kind === 'error'));
        assert.equal(f.api.state().sendLockDepth, 0);
        assert.equal(f.api.state().runInProgress, false);
        if (failure !== 'hide') assert.equal(f.executed.length, 0);
        assert.equal(f.notices.some(n => n.kind === 'success'), false);
        if (failure !== 'hide') assert.equal(f.notices.some(n => n.kind === 'info' && n.args[0].includes('保存成功')), false);
        assert.ok(f.context.chat.every(m => !m.is_system));
    });
}

test('switching chats while generating discards the result without saving or hiding', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.context.switchForTest = () => f.setContext({ ...f.context, chatId: 'chat-b', characterId: 1 });
    f.api.evaluate(`requestMainApiSummary = async () => { __fixtures.context.switchForTest(); return '正文'; };`);
    await f.api.runLargeSummary();
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('visibility changes while loading the book discard the result before saving', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.api.evaluate(`let generated = false;
        requestMainApiSummary = async () => { generated = true; return '已生成总结'; };
        ensureWorldBook = async () => {
        if (generated) __fixtures.context.chat[0].is_system = true;
        return __fixtures.book();
    };`);
    await f.api.runLargeSummary();
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('disabling automatic summaries during the request discards the result', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.api.evaluate(`requestMainApiSummary = async () => { applyEnabledState(false); return '正文'; };`);
    await f.api.runLargeSummary();
    await f.api.evaluate('enabledSaveChain');
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.ok(f.notices.some(n => n.kind === 'info' && n.args[0].includes('已取消')));
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('native quiet flow isolates the summary task, sends once, and filters raw reasoning', async () => {
    const f = await fixture();
    f.prepareSummary({ nativeRequest: true });
    const body = '<details><summary>大总结</summary>正文</details>';
    const rawText = `<star_cot>推理</star_cot>\n${body}`;
    f.context.extractMessageFromData = data => data.message;
    const realFetch = f.sandbox.fetch;
    let modelCalls = 0;
    f.sandbox.fetch = async (url, init) => {
        if (!url.includes('/chat-completions/generate')) return realFetch(url, init);
        modelCalls++;
        const payload = JSON.parse(init.body);
        assert.equal(payload.messages.length, 2);
        assert.equal(payload.messages[0].role, 'system');
        assert.ok(payload.messages[0].content.includes(f.api.state().settings.prompt));
        assert.ok(!payload.messages[0].content.includes('roleplay-preset'));
        assert.equal(payload.messages[1].role, 'user');
        assert.ok(payload.messages[1].content.includes('roleplay-preset'));
        assert.ok(payload.messages[1].content.includes('history'));
        assert.equal(payload.tools, undefined);
        return new Response(JSON.stringify({ message: rawText }));
    };
    const originalFetch = f.sandbox.fetch;
    f.context.generate = async (type, options, dryRun) => {
        assert.equal(type, 'quiet');
        assert.match(options.quiet_prompt, /不续写、重演或推进剧情/);
        assert.equal(options.quietToLoud, false);
        assert.equal(dryRun, false);
        f.api.onGenerationAfterCommands(type, {}, dryRun);
        let aborted = false;
        f.interceptor([], 60000, () => { aborted = true; }, type);
        assert.equal(aborted, false);
        const payload = { type, messages: [{ role: 'system', content: 'roleplay-preset' }, { role: 'user', content: 'history' }], tools: [{}], assistant_prefill: 'continue the story' };
        f.api.onMainApiRequest(payload);
        assert.equal(payload.assistant_prefill, undefined);
        await f.sandbox.fetch('/api/backends/chat-completions/generate', { body: JSON.stringify(payload) });
        return ''; // Native output regex can filter a custom details format.
    };
    assert.equal(await f.api.runLargeSummary(), true);
    assert.equal(modelCalls, 1);
    assert.equal(Object.values(f.writes[0].data.entries)[0].content, body);
    assert.equal(f.sandbox.fetch, originalFetch);
    assert.equal(f.api.state().sendLockDepth, 0);
});

for (const mixedOutput of [
    '<!-- style note --><novel_header>新的一章</novel_header><content>旅行者又动身去了渡口。</content><details><summary>大总结</summary>两人约好明早见。</details>',
    '<details><summary>大总结</summary>两人约好明早见。</details><UpdateVariable><JSONPatch>[{"op":"replace","path":"/time","value":"tomorrow"}]</JSONPatch></UpdateVariable>',
]) {
    test('mixed story or variable-update output is retained for review without saving or hiding', async () => {
        const f = await fixture();
        f.prepareSummary({ nativeRequest: true });
        f.context.generate = async () => {
            f.api.onMainApiRequest({ type: 'quiet', messages: [] });
            return mixedOutput;
        };
        assert.notEqual(await f.api.runLargeSummary(), true);
        assert.equal(f.writes.length, 0);
        assert.equal(f.executed.length, 0);
        assert.ok(f.notices.some(n => n.kind === 'error' && n.args[0].includes('剧情续写或变量更新')));
        assert.equal(f.api.evaluate('incompleteResults.get("archive-a").content'), mixedOutput);
        assert.equal(f.api.state().sendLockDepth, 0);
    });
}

test('stored entries stay off with recursion prevention; each scan lights only the current chat, without a write on switch', async () => {
    const f = await fixture();
    await f.api.evaluate('ensureArchive()');
    const entry = (uid, archiveId, cardKey) => ({
        uid, content: '旧总结', constant: true, disable: false, preventRecursion: false,
        extensions: { auto_large_summary: {
            owner: 'auto_large_summary', storageVersion: 2, archiveId, cardKey, round: 1,
            records: [{ round: 1, content: '旧总结', coveredFrom: 0, coveredTo: 5 }], coveredTo: 5,
        } },
    });
    await f.context.saveWorldInfo('喵喵大总结世界书', { entries: {
        0: entry(0, 'archive-a', 'a.png'), 1: entry(1, 'archive-b', 'b.png'),
        2: { uid: 2, content: '手写条目', constant: true, disable: false },
    } });
    f.api.evaluate(`ensureWorldBook = async () => __fixtures.book();
        prepareWorldBook = async () => __fixtures.book();
        activateWorldBook = async () => {};
        updateWorldBookStatus = async () => {};`);
    await f.api.evaluate(`prepareArchiveEntries('archive-a', { reconcileCursor: true })`);
    const saved = f.writes.at(-1).data.entries;
    for (const uid of [0, 1]) {
        assert.equal(saved[uid].constant, false);
        assert.equal(saved[uid].disable, true);
        assert.equal(saved[uid].preventRecursion, true);
    }
    assert.equal(saved[2].constant, true, 'a hand-written entry is never touched');
    assert.equal(saved[2].disable, false);
    assert.deepEqual(litUids(f), [0, 2]);
    f.context.characters.push({ name: '角色 B', avatar: 'b.png', chat: 'chat-b' });
    f.setContext({ ...f.context, characterId: 1, chatId: 'chat-b', chatMetadata: {
        auto_large_summary: { archiveId: 'archive-b', cardKey: 'b.png', chatId: 'chat-b' },
    } });
    const writes = f.writes.length;
    await f.api.evaluate('syncCurrentArchive()');
    assert.equal(f.writes.length, writes);
    assert.deepEqual(litUids(f), [1, 2]);
    f.api.evaluate('settings.enabled = false');
    assert.deepEqual(litUids(f), [2], 'a disabled plugin injects nothing even if an old book stored an entry on');
});

for (const [count, armed, expected] of [[59000, true, 0], [61000, true, 1], [80000, false, 0]]) {
    test(`reply threshold ${count}, armed=${armed} schedules ${expected} summary`, async () => {
        const f = await fixture();
        await f.api.evaluate('ensureArchive()');
        f.context.chatMetadata.auto_large_summary.autoTriggerArmed = armed;
        f.api.evaluate(`__fixtures.calls = 0; waitForCurrentGeneration = async () => true;
            assemblePrompt = async () => ({}); countAssembledPrompt = async () => ${count};
            runLargeSummary = async () => { __fixtures.calls++; return false; };`);
        f.api.lockSending();
        await f.api.checkAfterReply({ chatId: 'chat-a', characterId: 0, locked: true });
        assert.equal(f.api.evaluate('__fixtures.calls'), expected);
        assert.equal(f.api.state().sendLockDepth, 0);
    });
}

test('automatic trigger can be off while manual summaries still save and hide below the threshold', async () => {
    const f = await fixture({ autoEnabled: false, threshold: 999999 });
    f.prepareSummary();
    f.api.onGenerationAfterCommands('normal', {}, false);
    assert.equal(f.api.state().pendingGeneration, null);
    assert.equal(await f.api.runLargeSummary(), false);
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    assert.deepEqual(f.executed, ['/hide 0-9']);
    assert.equal(bookEntry(f).extensions.auto_large_summary.sourceEnd, 29);
    assert.equal(bookEntry(f).extensions.auto_large_summary.coveredTo, 9);
});

test('Lite uses the sent messages and continuation delta, with no preview or send lock', async () => {
    const f = await fixture({ threshold: 150 });
    await f.api.evaluate('ensureArchive()');
    assert.equal(f.api.state().settings.liteChecks, true);
    const archive = f.context.chatMetadata.auto_large_summary;
    const seen = [];
    let count = 200;
    f.context.countForTest = messages => { seen.push(messages); return count; };
    f.api.evaluate(`__fixtures.runs = 0; runLargeSummary = async () => { __fixtures.runs++; };
        const check = checkLiteReply; checkLiteReply = pending => (__fixtures.checked = check(pending));`);
    const turn = async type => {
        f.api.onGenerationAfterCommands(type, {}, false);
        f.api.onFinalPromptData({ prompt: [{ role: 'system', content: 'before formatting' }] }, false);
        f.api.onMainApiRequest({ type, messages: [{ role: 'user', content: 'sent input' }] });
        if (type === 'continue') f.context.chat.at(-1).mes += '续写';
        f.api.evaluate(`onMessageReceived(29, "${type}"); onGenerationEnded();`);
        assert.equal(f.api.state().sendLockDepth, 0);
        await new Promise(resolve => setTimeout(resolve, 5));
        await f.sandbox.__fixtures.checked;
    };
    await turn('normal');
    assert.equal(f.sandbox.__fixtures.runs, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(seen[0])), [
        { role: 'user', content: 'sent input' }, { role: 'assistant', content: '楼层 29' },
    ]);
    count = 90;
    archive.autoTriggerArmed = false;
    archive.summaryStillOverThreshold = true;
    await turn('continue');
    assert.equal(seen[1].at(-1).content, '续写');
    assert.equal(archive.lastPromptTokens, 90);
    assert.equal(archive.autoTriggerArmed, true);
    assert.equal(archive.summaryStillOverThreshold, false);
    f.api.evaluate('scheduleVisibilityRefresh()');
    assert.equal(f.api.evaluate('visibilityRefreshTimer'), null);
});

test('new input, edits and archive switches discard an in-flight Lite count without blocking a send', async () => {
    for (const change of ['send', 'edit', 'switch']) {
        const f = await fixture();
        await f.api.evaluate('ensureArchive()');
        const archive = f.context.chatMetadata.auto_large_summary;
        let finish;
        f.context.getTokenCountAsync = () => new Promise(resolve => { finish = resolve; });
        f.api.evaluate('__fixtures.runs = 0; runLargeSummary = async () => { __fixtures.runs++; };');
        f.api.onGenerationAfterCommands('normal', {}, false);
        f.api.onFinalPromptData({ prompt: 'text completion input' }, false);
        const checked = f.api.evaluate('checkLiteReply({ ...pendingGeneration, replyIndex: 29 })');
        const event = f.event('keydown', '下一句');
        f.api.blockSendInput(event);
        assert.equal(event.prevented, false);
        if (change === 'send') f.api.onGenerationAfterCommands('normal', {}, false);
        if (change === 'edit') f.api.evaluate('onChatContentChanged(0)');
        if (change === 'switch') f.setContext({ ...f.context, chatId: 'chat-b', chatMetadata: {} });
        finish(90000);
        await checked;
        assert.equal(archive.lastPromptTokens, undefined);
        assert.equal(f.sandbox.__fixtures.runs, 0);
        assert.equal(f.api.state().sendLockDepth, 0);
    }
});

test('auto preference is persisted independently and legacy settings keep automatic behavior', async () => {
    const f = await fixture();
    assert.equal(f.api.state().settings.autoEnabled, true);
    f.api.evaluate('settingsDraft.autoEnabled = false; scheduleChatSync = async () => {};');
    await f.api.saveSettingsDraft();
    assert.equal(f.savedPreferences.at(-1).auto_large_summary.autoEnabled, false);
    assert.equal(f.api.state().settings.enabled, true);
    const reloaded = await fixture(f.savedPreferences.at(-1).auto_large_summary);
    assert.equal(reloaded.api.state().settings.autoEnabled, false);
});

test('manual compaction works immediately after summarizing without new messages or visibility changes', async () => {
    const f = await fixture({ autoEnabled: false });
    f.prepareSummary();
    await f.api.runLargeSummary({ manual: true });
    const flags = structuredClone(f.context.chat);
    const count = f.executed.length;
    f.api.evaluate(`requestMainApiSummary = async (_context, prompt, options) => {
        if (!options.sourceOnly || !prompt.includes('事件记录')) throw new Error('missing explicit source');
        return '合并后的短总结';
    };`);
    assert.equal(await f.api.runLargeSummary({ operation: 'compact' }), true);
    const entry = bookEntry(f);
    assert.equal(entry.content, '合并后的短总结');
    assert.equal(entry.extensions.auto_large_summary.records.length, 2);
    assert.equal(entry.extensions.auto_large_summary.records.at(-1).sourceEnd, 29);
    assert.equal(entry.extensions.auto_large_summary.records.at(-1).operation, 'compact');
    assert.equal(f.executed.length, count);
    assert.deepEqual(f.context.chat, flags);
});

test('compaction of an empty archive does not call the model or hide anything', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.api.evaluate('requestMainApiSummary = async () => { throw new Error("must not call"); };');
    assert.equal(await f.api.runLargeSummary({ operation: 'compact' }), false);
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('source-only generation sends only the supplied task despite unrelated current chat and depth settings', async () => {
    const f = await fixture({ instructionPosition: 'depth', instructionDepth: 0 });
    f.prepareSummary({ nativeRequest: true });
    f.context.generate = async () => {
        f.api.onGenerationAfterCommands('quiet', {}, false);
        f.interceptor([], 100000, () => assert.fail('unexpected abort'), 'quiet');
        const payload = { type: 'quiet', messages: [{ role: 'user', content: '不应进入合并的当前剧情' }] };
        f.api.onMainApiRequest(payload);
        assert.equal(payload.messages.length, 1);
        assert.equal(payload.messages[0].content, '仅整理：旧总结正文');
        return '已合并';
    };
    const result = await f.api.evaluate('requestMainApiSummary(getContext(), "仅整理：旧总结正文", { sourceOnly: true })');
    assert.equal(result, '已合并');
});

test('a fresh branch receives its own identity and never inherits summaries extending past its endpoint', async () => {
    const f = await fixture();
    f.context.chatMetadata.integrity = 'parent-integrity';
    f.prepareSummary();
    await f.api.runLargeSummary();
    const parent = structuredClone(bookEntry(f));
    const branch = { ...f.context, chatId: 'branch-b', chat: structuredClone(f.context.chat.slice(0, 15)),
        chatMetadata: { ...structuredClone(f.context.chatMetadata), integrity: 'branch-integrity' } };
    f.setContext(branch);
    const info = await f.api.evaluate('ensureArchive()');
    assert.notEqual(info.archive.archiveId, parent.extensions.auto_large_summary.archiveId);
    await f.api.evaluate('(async () => initializeBranchArchive(getContext(), await ensureArchive(), __fixtures.book()))()');
    assert.equal(info.archive.branch.needsRebuild, true);
    assert.equal(info.archive.lastSummarizedThrough, -1);
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false);
    const writes = f.writes.length;
    f.api.evaluate(`requestMainApiSummary = async () => { __fixtures.branchModelCalled = true; return '不应生成'; };`);
    assert.equal(await f.api.runLargeSummary({ operation: 'rebuild' }), false);
    assert.equal(f.sandbox.__fixtures.branchModelCalled, undefined);
    assert.equal(bookEntry(f), undefined);
    assert.equal(info.archive.branch.needsRebuild, true);
    assert.equal(f.writes.length, writes);
    const parentAfter = f.sandbox.__fixtures.book().entries[parent.uid];
    assert.equal(parentAfter.content, parent.content);
    assert.deepEqual(parentAfter.extensions, parent.extensions);
});

async function openTruncatedBranch({ visible = false, partial = false } = {}) {
    const f = await fixture({ keepRecent: 12 });
    f.prepareSummary();
    f.api.evaluate('requestMainApiSummary = async () => "主线第一轮";');
    assert.equal(await f.api.runLargeSummary(), true);
    if (partial) {
        f.context.chat.push(...Array.from({ length: 22 }, (_, i) => ({ mes: '主线追加 ' + i })));
        f.api.evaluate('requestMainApiSummary = async () => "主线第二轮";');
        assert.equal(await f.api.runLargeSummary(), true);
    }
    const parent = structuredClone(bookEntry(f));
    const child = { ...f.context, chat: structuredClone(f.context.chat.slice(0, partial ? 37 : 24)),
        chatMetadata: structuredClone(f.context.chatMetadata), chatId: 'branch-24' };
    if (visible) child.chat.forEach(message => { message.is_system = false; });
    f.setContext(child);
    const c = overviewControls(f);
    f.controls.set('.als-next-action', { dataset: {} });
    f.api.evaluate(`prepareWorldBook = async () => __fixtures.book(); updateWorldBookStatus = async () => {};
        requestMainApiSummary = async (_, prompt, options) => {
            __fixtures.sent = { prompt, sourceOnly: options.sourceOnly };
            return '只属于分支';
        };`);
    await f.api.evaluate('syncCurrentArchive()');
    return { f, c, child, parent, archive: child.chatMetadata.auto_large_summary };
}

test('visible branches, including stuck 1.8.3 copies, work as fresh chats with no parent injection', async () => {
    const { f, c, archive, parent } = await openTruncatedBranch({ visible: true });
    assert.equal(archive.branch.needsRebuild, false);
    archive.branch.needsRebuild = true;
    await f.api.evaluate('syncCurrentArchive()');
    assert.equal(archive.branch.needsRebuild, false);
    assert.equal(c('.als-run').hidden, false);
    assert.equal(c('.als-run').disabled, false);
    assert.equal(c('.als-retain-memory').hidden, true);
    assert.deepEqual(litUids(f), []);
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), true);
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    assert.equal(bookEntry(f).content, '只属于分支');
    assert.deepEqual(f.sandbox.__fixtures.book().entries[parent.uid], parent);
});

for (const partial of [false, true]) {
    test(`branch review only sends confirmed originals after the last matching record (partial=${partial})`, async () => {
        const { f, c, child, archive, parent } = await openTruncatedBranch({ partial });
        const before = structuredClone(child.chat);
        const writes = f.writes.length;
        assert.equal(archive.branch.needsRebuild, true);
        assert.equal(c('.als-next-action').dataset.action, 'rebuild');
        assert.equal(c('.als-next-action').disabled, false);
        assert.equal(c('.als-retain-memory').hidden, false);
        assert.equal(c('.als-retain-memory').textContent, partial ? '保留当前总结' : '跳过隐藏楼层');
        assert.equal(f.api.evaluate('canSummarize(getContext(),true)'), false);
        let question;
        f.sandbox.window.confirm = message => { question = message; return false; };
        const run = () => f.api.runLargeSummary({ operation: 'rebuild', confirmUpdate: true });
        assert.equal(await run(), false);
        assert.match(question, partial ? /第 30 层.*\n.*7 条已隐藏/ : /从头整理.*\n.*18 条已隐藏/);
        assert.equal(f.sandbox.__fixtures.sent, undefined);
        assert.equal(f.writes.length, writes);
        assert.deepEqual(child.chat, before);
        f.sandbox.window.confirm = () => true;
        assert.equal(await run(), true);
        const sent = f.sandbox.__fixtures.sent;
        assert.equal(sent.sourceOnly, true);
        if (partial) {
            assert.match(sent.prompt, /主线第一轮/);
            assert.match(sent.prompt, /主线追加 6/);
            assert.doesNotMatch(sent.prompt, /主线第二轮|主线追加 7|楼层 0/);
        } else {
            assert.match(sent.prompt, /楼层 0/);
            assert.match(sent.prompt, /楼层 23/);
            assert.doesNotMatch(sent.prompt, /主线第一轮|楼层 24/);
        }
        assert.equal(bookEntry(f).content, '只属于分支');
        assert.equal(archive.branch.needsRebuild, false);
        assert.deepEqual(litUids(f), [bookEntry(f).uid]);
        assert.deepEqual(f.sandbox.__fixtures.book().entries[parent.uid], parent);
    });

    test(`branch decision to skip hidden text survives reload without changing visibility or calling the model (partial=${partial})`, async () => {
        const { f, child, archive } = await openTruncatedBranch({ partial });
        const before = structuredClone(child.chat);
        const writes = f.writes.length;
        const save = child.saveMetadata;
        child.saveMetadata = async () => { throw new Error('metadata failed'); };
        assert.equal(await f.api.evaluate('retainCurrentMemory()'), false);
        assert.equal(archive.branch.needsRebuild, true);
        child.saveMetadata = save;
        assert.equal(await f.api.evaluate('retainCurrentMemory()'), true);
        await f.api.evaluate('syncCurrentArchive()');
        assert.equal(archive.branch.needsRebuild, false);
        assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), true);
        assert.equal(bookEntry(f)?.content, partial ? '主线第一轮' : undefined);
        assert.equal(f.writes.length, writes);
        assert.deepEqual(child.chat, before);
        assert.equal(f.sandbox.__fixtures.sent, undefined);
    });
}

test('a branch can summarize its visible tail after skipping hidden originals without a new hide command', async () => {
    const { f, c, child } = await openTruncatedBranch();
    assert.equal(await f.api.evaluate('retainCurrentMemory()'), true);
    assert.equal(c('.als-run').hidden, false);
    assert.equal(c('.als-run').disabled, false);
    const before = structuredClone(child.chat), commands = f.executed.length;
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    assert.equal(f.sandbox.__fixtures.sent.sourceOnly, false);
    assert.equal(f.executed.length, commands);
    assert.deepEqual(child.chat, before);
    assert.equal(c('.als-run').disabled, true);
});

test('branch recovery keeps only verified hide ownership and releases the old gate on unhide', async () => {
    const { f, child, archive } = await openTruncatedBranch();
    assert.equal(archive.summaryHidden.changes.length, 18);
    child.chat[22].is_system = true;
    assert.equal(await f.api.evaluate('restoreOrphanedMessages()'), true);
    assert.equal(child.chat[22].is_system, true);
    assert.equal(f.executed.at(-1), '/unhide 0-17');
    assert.equal(archive.branch.needsRebuild, false);
});

test('confirmed update without a checkpoint resumes with the original prompt, then can be undone', async () => {
    const f = await fixture({ autoEnabled: false });
    f.prepareSummary();
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    const previous = bookEntry(f).content;
    f.context.chat[0].mes = '更正过的开场';
    f.api.evaluate(`onChatContentChanged();
        requestMainApiSummary = async (_, prompt) => { __fixtures.sent = prompt; throw new Error('unavailable'); };`);
    let confirms = 0;
    f.sandbox.window.confirm = () => { confirms++; return true; };
    assert.notEqual(await f.api.runLargeSummary({ operation: 'rebuild', confirmUpdate: true }), true);
    assert.equal(bookEntry(f).content, previous);
    assert.match(f.sandbox.__fixtures.sent, /更正过的开场/);
    assert.ok(!f.sandbox.__fixtures.sent.includes(previous));
    f.api.evaluate(`requestMainApiSummary = async (_, prompt) => prompt === __fixtures.sent ? '新记忆' : '';`);
    assert.equal(await f.api.evaluate('resumeSummaryJob()'), true);
    assert.equal(confirms, 1);
    assert.equal(bookEntry(f).content, '新记忆');
    await f.api.evaluate('recoverLatestSummary("undo")');
    assert.equal(bookEntry(f).content, previous);
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, true);
});

test('ordinary new chats start without memory; explicitly importing a same-card summary creates an independent first record', async () => {
    const f = await fixture({ autoEnabled: false });
    const source = ownedSummaryEntry(0, 'previous');
    source.extensions.auto_large_summary.chatName = '旧档';
    f.sandbox.__fixtures.source = source;
    await f.context.saveWorldInfo('喵喵大总结世界书', {entries:{0:source}});
    f.api.evaluate('activateWorldBook = async () => {}; updateWorldBookStatus = async () => {};');
    await f.api.evaluate('syncCurrentArchive()');
    assert.equal(f.api.evaluate('currentSummaryEntry'), null);
    const originalChat = structuredClone(f.context.chat);
    f.sandbox.window.confirm = () => false;
    await f.api.evaluate('carrySummary(__fixtures.source, {intoCurrent:true})');
    assert.equal(f.context.chatMetadata.auto_large_summary.pendingContinuation, undefined);
    assert.equal(Object.keys(f.sandbox.__fixtures.book().entries).length, 1);
    f.sandbox.window.confirm = () => true;
    await f.api.evaluate('carrySummary(__fixtures.source, {intoCurrent:true})');
    const target = bookEntry(f);
    assert.notEqual(target.extensions.auto_large_summary.archiveId, 'previous');
    assert.equal(target.content, source.content);
    assert.deepEqual(litUids(f), [target.uid], 'only the imported copy is injected here');
    assert.equal(target.extensions.auto_large_summary.records[0].operation, 'carry');
    assert.equal(target.extensions.auto_large_summary.lastOperation, undefined);
    assert.equal(f.context.chatMetadata.auto_large_summary.lastSummarizedThrough, -1);
    assert.equal(f.context.chatMetadata.auto_large_summary.pendingContinuation, undefined);
    assert.deepEqual(f.context.chat, originalChat);
    assert.deepEqual(f.executed, []);
    assert.equal(f.api.evaluate('branchRecords(archiveRecords(currentSummaryEntry), [])[0].operation'), 'carry');
    const writes = f.writes.length;
    await f.api.evaluate('carrySummary(__fixtures.source, {intoCurrent:true})');
    assert.equal(f.writes.length, writes);
});

test('a failed continuation metadata save can be retried without duplicating the world-book copy', async () => {
    const f = await fixture({autoEnabled:false});
    const archive = (await f.api.evaluate('ensureArchive()')).archive;
    archive.pendingContinuation = {id:archive.archiveId, cardKey:'a.png', bookName:archive.worldBookName,
        fromChat:'源存档', content:'已保存的接续记忆', createdAt:'2026-11-12'};
    await f.context.saveWorldInfo(archive.worldBookName, {entries:{0:ownedSummaryEntry(0,'previous')}});
    f.api.evaluate('activateWorldBook = async () => {}; updateWorldBookStatus = async () => {};');
    f.context.saveMetadata = async () => { if (!archive.pendingContinuation) throw Error('metadata write failed'); };
    await assert.rejects(f.api.evaluate('syncCurrentArchive()'), /metadata write failed/);
    assert.ok(archive.pendingContinuation);
    let aborted = false;
    f.interceptor([], 1000, () => { aborted = true; }, 'normal');
    assert.equal(aborted, true);
    const first = bookEntry(f);
    f.context.saveMetadata = async () => {};
    await f.api.evaluate('syncCurrentArchive()');
    assert.equal(archive.pendingContinuation, undefined);
    const persisted = f.sandbox.__fixtures.book().entries;
    assert.equal(Object.keys(persisted).length, 2);
    assert.equal(persisted[first.uid].extensions.auto_large_summary.records.length, 1);
    assert.equal(persisted[first.uid].content, '已保存的接续记忆');
});

test('creating a continuation imports only its header and never opens the result on a different character', async () => {
    const f = await fixture({autoEnabled:false});
    const entry = ownedSummaryEntry(0,'previous');
    entry.extensions.auto_large_summary.chatName = '旧档';
    f.sandbox.__fixtures.source = entry;
    f.sandbox.FormData = FormData;
    f.sandbox.Blob = Blob;
    await f.context.saveWorldInfo('喵喵大总结世界书', {entries:{0:entry}});
    f.context.openCharacterChat = () => assert.fail('wrong character');
    const fetch = f.sandbox.fetch;
    let uploads = 0;
    f.sandbox.fetch = async (url, init) => {
        if (url !== '/api/chats/import') return fetch(url, init);
        uploads++;
        const lines = (await init.body.get('avatar').text()).split('\n');
        assert.equal(lines.length, 1);
        const header = JSON.parse(lines[0]);
        assert.equal(header.chat_metadata.auto_large_summary.pendingContinuation.content, entry.content);
        assert.notEqual(header.chat_metadata.auto_large_summary.archiveId, 'previous');
        f.setContext({...f.context, characterId:undefined});
        return Response.json({res:true,fileNames:['new.jsonl']});
    };
    await f.api.evaluate('carrySummary(__fixtures.source)');
    assert.equal(uploads, 1);
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(Object.keys(f.sandbox.__fixtures.book().entries).length, 1);
});

test('round deletion uses the record the user selected and refuses a stale list index', async () => {
    const f = await fixture({autoEnabled:false});
    const entry = ownedSummaryEntry(2,'previous');
    const meta = entry.extensions.auto_large_summary;
    meta.characterName = '角色 A';
    meta.chatName = '旧故事';
    meta.records.push({round:2, mode:'incremental', content:'第二轮'});
    entry.content += '\n\n第二轮';
    const book = {entries:{2:entry}};
    await f.context.saveWorldInfo('喵喵大总结世界书', book);
    f.api.evaluate(`directoryData = __fixtures.book(); selectedSummary = {uid:2, archiveId:'previous', bookName:settings.worldBookName};
        syncCurrentArchive = async () => {}; renderDirectory = async () => {}; showSummary = () => {};`);
    f.controls.get('.als-history-select').value = '0';
    meta.records.shift();
    entry.content = '第二轮';
    await f.context.saveWorldInfo('喵喵大总结世界书', book);
    const writes = f.writes.length;
    await assert.rejects(f.api.evaluate('deleteSummarySelection({roundOnly:true})'), /轮次已变动/);
    assert.equal(f.writes.length, writes);
    f.api.evaluate('directoryData = __fixtures.book()');
    await f.api.evaluate('deleteSummarySelection({roundOnly:true})');
    assert.equal(f.sandbox.__fixtures.book().entries[2], undefined);
});

test('deleting the current summary restores originals from multiple runs and preserves a manually hidden message', async () => {
    const f = await fixture({ autoEnabled: false, keepRecent: 8 });
    f.prepareSummary();
    f.context.chat[2].is_system = true;
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    f.context.chat.push(...Array.from({ length: 10 }, (_, i) => ({ mes: `新楼层 ${i}`, name: '角色 A', is_system: false })));
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    const entry = bookEntry(f);
    f.sandbox.__fixtures.selection = { uid: entry.uid, archiveId: 'archive-a', bookName: f.api.state().settings.worldBookName };
    f.api.evaluate('syncCurrentArchive = async () => {};');
    await f.api.evaluate('deleteSummarySelection({ selection: __fixtures.selection })');
    assert.deepEqual(Object.keys(f.sandbox.__fixtures.book().entries), []);
    assert.deepEqual(f.context.chat.flatMap((message, index) => message.is_system ? [index] : []), [2]);
    assert.equal(f.context.chatMetadata.auto_large_summary.lastSummarizedThrough, -1);
    assert.match(f.controls.get('.als-status').textContent, /已恢复 31 条隐藏原文/);
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
});

test('older hidden originals with no summary can be recovered after explicit confirmation', async () => {
    const f = await fixture({ autoEnabled: false });
    f.prepareSummary();
    f.context.chat[3].is_system = true;
    let requested;
    f.sandbox.window.confirm = text => { requested = text; return false; };
    assert.equal(await f.api.evaluate('restoreOrphanedMessages()'), false);
    assert.match(requested, /可能包括你之前手动隐藏的楼层/);
    assert.equal(f.context.chat[3].is_system, true);
    assert.deepEqual(f.executed, []);
    f.sandbox.window.confirm = () => true;
    assert.equal(await f.api.evaluate('restoreOrphanedMessages()'), true);
    assert.equal(f.context.chat[3].is_system, false);
    assert.deepEqual(f.executed, ['/unhide 3-3']);
    assert.match(f.controls.get('.als-status').textContent, /已恢复 1 条原文/);
});

test('branch inheritance uses actual source endpoint, not the earlier hide boundary', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    const parentId = f.context.chatMetadata.auto_large_summary.archiveId;
    const branch = { ...f.context, chatId: 'branch-c', chat: structuredClone(f.context.chat), chatMetadata: structuredClone(f.context.chatMetadata) };
    f.setContext(branch);
    const info = await f.api.evaluate('ensureArchive()');
    await f.api.evaluate('(async () => initializeBranchArchive(getContext(), await ensureArchive(), __fixtures.book()))()');
    const entry = bookEntry(f);
    assert.notEqual(entry.extensions.auto_large_summary.archiveId, parentId);
    assert.equal(entry.extensions.auto_large_summary.records.length, 1);
    assert.equal(info.archive.lastSummarizedThrough, 9);
    assert.equal(info.archive.sourceEnd, 29);
    assert.equal(info.archive.branch.needsRebuild, false);
});

test('a copied archive retains verified hides but discards parent recovery flags and estimates', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    const parent = f.context.chatMetadata.auto_large_summary;
    Object.assign(parent, { undoAtLength: 30, bookMovedFrom: '旧书', lastPromptTokens: 777,
        lastSummaryTokens: 123, liteEstimate: true, autoTriggerArmed: false, summaryStillOverThreshold: true,
        sourceChanged: true, sourceChangeAcknowledgement: { round: 1 }, customExtensionField: 42 });
    const child = { ...f.context, chatId: 'branch-clean', chat: structuredClone(f.context.chat),
        chatMetadata: structuredClone(f.context.chatMetadata) };
    f.setContext(child);
    const { archive } = await f.api.evaluate('ensureArchive()');
    for (const key of ['undoAtLength', 'bookMovedFrom', 'lastPromptTokens', 'lastSummaryTokens', 'liteEstimate',
        'memoryBackup', 'sourceChanged', 'sourceChangeAcknowledgement']) assert.equal(Object.hasOwn(archive, key), false, key);
    assert.equal(archive.autoTriggerArmed, true);
    assert.equal(archive.summaryStillOverThreshold, false);
    assert.equal(archive.customExtensionField, 42);
    assert.equal(archive.summaryHidden.changes.length, 10);
    assert.equal(parent.undoAtLength, 30);
    await f.api.evaluate('(async () => initializeBranchArchive(getContext(), await ensureArchive(), __fixtures.book()))()');
    assert.equal(archive.sourceDigest, parent.sourceDigest);
    assert.equal(archive.lastSummarizedThrough, 9);
    assert.equal(archive.sourceEnd, 29);
    assert.equal(archive.branch.needsRebuild, false);
});

test('branch initialization after a delay cannot inherit past the original fork even if the new text matches', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    const child = { ...f.context, chatId: 'branch-delayed', chat: structuredClone(f.context.chat.slice(0, 15)),
        chatMetadata: structuredClone(f.context.chatMetadata) };
    f.setContext(child);
    const { archive } = await f.api.evaluate('ensureArchive()');
    assert.equal(archive.branch.point, 14);
    child.chat.push(...structuredClone(f.context.chat.slice(15)));
    const writes = f.writes.length;
    await f.api.evaluate('(async () => initializeBranchArchive(getContext(), await ensureArchive(), __fixtures.book()))()');
    assert.equal(bookEntry(f), undefined);
    assert.equal(f.writes.length, writes);
    assert.equal(archive.lastSummarizedThrough, -1);
    assert.equal(archive.sourceEnd, null);
    assert.equal(archive.branch.needsRebuild, true);
});

test('a branch cannot adopt an unmarked parent with the same truncated title and keeps its recovery choice', async () => {
    const f = await fixture();
    const title = '长聊天'.repeat(40);
    f.context.chatId = title + '-parent';
    f.prepareSummary();
    assert.equal(await f.api.runLargeSummary(), true);
    const book = stripMarkers(f.sandbox.__fixtures.book());
    delete f.api.state().settings.entryIndex;
    const child = { ...f.context, chatId: title + '-branch', chat: structuredClone(f.context.chat.slice(0, 15)),
        chatMetadata: structuredClone(f.context.chatMetadata) };
    f.setContext(child);
    const info = await f.api.evaluate('ensureArchive()');
    const writes = f.writes.length;
    await f.api.evaluate('initializeBranchArchive')(child, info, book);
    assert.equal(await f.api.evaluate('readCurrentMemory')(child, info, book), null);
    assert.equal(info.archive.branch.needsRebuild, true);
    assert.equal(info.archive.round, 0);
    assert.equal(f.writes.length, writes);
    assert.equal(Object.values(book.entries)[0].extensions, undefined);
});

test('renaming a chat with the same host integrity preserves identity and history', async () => {
    const f = await fixture();
    f.context.chatMetadata.integrity = 'stable-chat-identity';
    const before = await f.api.evaluate('ensureArchive()');
    const id = before.archive.archiveId;
    f.context.chatId = 'renamed-chat';
    const after = await f.api.evaluate('ensureArchive()');
    assert.equal(after.archive.archiveId, id);
    assert.equal(after.archive.chatId, 'renamed-chat');
    assert.equal(after.archive.branch, undefined);
});

test('legacy copied metadata without source endpoints is isolated and visible originals can be summarized immediately', async () => {
    const f = await fixture();
    await f.api.evaluate('ensureArchive()');
    const entry = ownedSummaryEntry(0, 'archive-a');
    await f.context.saveWorldInfo('喵喵大总结世界书', { entries: { 0: entry } });
    f.context.chatId = 'legacy-copy';
    const info = await f.api.evaluate('ensureArchive()');
    await f.api.evaluate('(async () => initializeBranchArchive(getContext(), await ensureArchive(), __fixtures.book()))()');
    assert.notEqual(info.archive.archiveId, 'archive-a');
    assert.equal(info.archive.branch.needsRebuild, false);
    assert.equal(info.archive.round, 0);
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), true);
    assert.equal(Object.keys(f.writes.at(-1).data.entries).length, 1);
});

test('hide failure has a persistent retry that performs no additional generation', async () => {
    const f = await fixture();
    f.prepareSummary();
    const nativeExecute = f.context.executeSlashCommandsWithOptions.bind(f.context);
    f.context.executeSlashCommandsWithOptions = async () => { throw new Error('temporary hide failure'); };
    await f.api.runLargeSummary();
    const saved = bookEntry(f);
    assert.equal(saved.extensions.auto_large_summary.lastOperation.phase, 'saved');
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false, 'pending hiding is not replaced by another automatic model call');
    f.context.executeSlashCommandsWithOptions = nativeExecute;
    f.api.evaluate('requestMainApiSummary = async () => { throw new Error("must not regenerate"); };');
    await f.api.evaluate('recoverLatestSummary("retry")');
    assert.deepEqual(f.executed, ['/hide 0-9']);
    assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.phase, 'complete');
    assert.equal(bookEntry(f).extensions.auto_large_summary.records.length, 1);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('recovery survives page reload and restores only messages hidden by the operation', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.context.chat[4].is_system = true;
    await f.api.runLargeSummary();
    const g = await fixture(f.api.state().settings);
    g.context.chat = structuredClone(f.context.chat);
    g.context.chatMetadata = structuredClone(f.context.chatMetadata);
    await g.context.saveWorldInfo('喵喵大总结世界书', structuredClone(f.writes.at(-1).data));
    g.prepareSummary();
    await g.api.evaluate('recoverLatestSummary("restore")');
    assert.equal(g.context.chat[4].is_system, true, 'preexisting hidden message stays hidden');
    assert.equal(g.context.chat.filter(message => message.is_system).length, 1);
    assert.equal(bookEntry(g).extensions.auto_large_summary.lastOperation.messagesRestored, true);
});

for (const change of ['edit', 'manual-visibility', 'swipe']) {
    test(`recovery refuses to overwrite a later ${change} change`, async () => {
        const f = await fixture();
        f.prepareSummary();
        await f.api.runLargeSummary();
        const commands = f.executed.length;
        if (change === 'edit') f.context.chat[1].mes = '用户修改了原文';
        if (change === 'swipe') f.context.chat[1].swipe_id = 1;
        if (change === 'manual-visibility') {
            f.context.SlashCommandParser = { commands: { hide: { callback: async () => '' } } };
            f.api.installVisibilityCommandHooks();
            await f.context.SlashCommandParser.commands.hide.callback({}, '0-9');
        }
        await f.api.evaluate('recoverLatestSummary("restore")');
        assert.equal(f.executed.length, commands);
        assert.ok(f.notices.some(notice => String(notice.args?.[0]).includes('未覆盖你的操作')));
        assert.equal(f.api.state().sendLockDepth, 0);
    });
}

test('undo restores the previous injected text but preserves the undone output in history', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    const original = bookEntry(f).content;
    const flags = structuredClone(f.context.chat);
    f.api.evaluate('requestMainApiSummary = async () => "新合并正文";');
    await f.api.runLargeSummary({ operation: 'compact' });
    await f.api.evaluate('recoverLatestSummary("undo")');
    const entry = bookEntry(f);
    assert.equal(entry.content, original);
    assert.equal(entry.extensions.auto_large_summary.records.length, 2);
    assert.equal(entry.extensions.auto_large_summary.records[1].content, '新合并正文');
    assert.equal(entry.extensions.auto_large_summary.records[1].undone, true);
    assert.deepEqual(f.context.chat, flags);
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false);
    assert.equal(f.api.evaluate('canSummarize(getContext(), false)'), true);
});

test('undo of the first summary can be followed by restoring its original messages', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    await f.api.evaluate('recoverLatestSummary("undo")');
    assert.equal(bookEntry(f).content, '');
    assert.equal(bookEntry(f).disable, true);
    await f.api.evaluate('recoverLatestSummary("restore")');
    assert.ok(f.context.chat.every(message => !message.is_system));
    assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.messagesRestored, true);
});

test('undo will not overwrite a manually edited world book entry', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    const data = structuredClone(f.writes.at(-1).data);
    data.entries[0].content = '用户在世界书中修正了总结';
    await f.context.saveWorldInfo('喵喵大总结世界书', data);
    const writes = f.writes.length;
    await f.api.evaluate('recoverLatestSummary("undo")');
    assert.equal(f.writes.length, writes);
    assert.equal(bookEntry(f).content, '用户在世界书中修正了总结');
});

test('editing the existing entry refreshes the panel and preserves the short version across append, checkpoint and undo', async () => {
    const f = await fixture({ autoEnabled: false });
    f.prepareSummary();
    const c = overviewControls(f);
    for (const key of ['.als-world-book-edit', '.als-undo-restore', '.als-memory-excerpt']) f.controls.set(key, {});
    f.controls.set('.als-next-action', { dataset: {} });
    f.api.evaluate('requestMainApiSummary = async () => "长正文，含用户稍后删去的细节。"');
    await f.api.runLargeSummary({ manual: true });
    const data = structuredClone(f.writes.at(-1).data);
    const flags = structuredClone(f.context.chat);
    const before = data.entries[0].extensions.auto_large_summary;
    data.entries[0].content = '钥匙交给了白露。';
    await f.context.saveWorldInfo(f.api.state().settings.worldBookName, data);
    const writes = f.writes.length;
    await f.api.evaluate('onWorldBookUpdated("别的世界书")');
    assert.equal(c('.als-world-book-edit').hidden, true);
    await f.api.evaluate('onWorldBookUpdated(settings.worldBookName)');
    assert.equal(c('.als-world-book-edit').hidden, false);
    assert.equal(c('.als-undo-restore').hidden, true);
    assert.equal(c('.als-memory-excerpt').textContent, '钥匙交给了白露。');
    assert.equal(f.writes.length, writes);
    assert.deepEqual(f.context.chat, flags);

    f.context.chat.push({ mes: '白露次日启程。', is_user: false, name: '角色 A' });
    f.api.evaluate('requestMainApiSummary = async () => "白露次日启程。"');
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    const entry = bookEntry(f);
    assert.equal(entry.content, '钥匙交给了白露。\n\n白露次日启程。');
    const [original, edit, latest] = entry.extensions.auto_large_summary.records;
    assert.match(original.content, /删去的细节/);
    assert.equal(edit.operation, 'manual-edit');
    assert.equal(edit.content, '钥匙交给了白露。');
    assert.equal(edit.sourceEnd, before.sourceEnd);
    assert.equal(edit.sourceDigest, before.sourceDigest);
    assert.equal(latest.round, edit.round + 1);
    const checkpoint = () => f.api.evaluate('memoryUpdateCheckpoint(archiveRecords(currentSummaryEntry), getContext().chat)');
    assert.equal(checkpoint().content, entry.content);
    await f.api.evaluate('recoverLatestSummary("undo")');
    assert.equal(bookEntry(f).content, edit.content);
    assert.equal(bookEntry(f).extensions.auto_large_summary.round, edit.round);
    assert.equal(checkpoint().content, edit.content);
});

test('rebuild never falls back behind a manual replacement with unverifiable sources', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    f.context.chat.push({ mes: '新剧情' });
    await f.api.runLargeSummary();
    const data = structuredClone(f.writes.at(-1).data);
    data.entries[0].content = '只保留这版。';
    await f.context.saveWorldInfo(f.api.state().settings.worldBookName, data);
    f.context.chat.at(-1).mes = '改变最后一层，但第一轮来源仍有效';
    f.api.evaluate('requestMainApiSummary = async () => { throw new Error("unexpected model call"); }');
    const writes = f.writes.length, hides = f.executed.length;
    assert.equal(await f.api.runLargeSummary({ operation: 'rebuild' }), false);
    assert.equal(f.writes.length, writes);
    assert.equal(f.executed.length, hides);
    assert.equal(bookEntry(f).content, '只保留这版。');
});

test('edits to the retained recent messages during generation also discard the stale summary', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.api.evaluate(`requestMainApiSummary = async () => {
        __fixtures.context.chat.at(-1).mes = '最近原文发生变化';
        return '已经过时的总结';
    };`);
    await f.api.runLargeSummary();
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
});

test('filling a gap during generation discards the summary before saving or hiding', async () => {
    const f = await fixture();
    f.prepareSummary();
    delete f.context.chat[1];
    let generated = false;
    f.context.fillGap = () => {
        generated = true;
        f.context.chat[1] = { mes: '补回的原文' };
    };
    f.api.evaluate(`requestMainApiSummary = async () => {
        getContext().fillGap();
        return '缺少补回原文的总结';
    };`);
    await f.api.runLargeSummary();
    assert.equal(generated, true);
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('explicit cancellation discards the result and clears task controls without disabling the plugin', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.api.evaluate('requestMainApiSummary = async () => { cancelCurrentTask(); return "取消后的结果"; };');
    await f.api.runLargeSummary();
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.equal(f.api.state().settings.enabled, true);
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.controls.get('.als-cancel').hidden, true);
});

test('disabled mode permits an explicit read-only book request without creating or activating anything', async () => {
    const f = await fixture({ enabled: false });
    const data = { entries: { 0: ownedSummaryEntry(0, 'archive-a') } };
    await f.context.saveWorldInfo('喵喵大总结世界书', data);
    f.writes.length = 0;
    const read = await f.api.evaluate('prepareWorldBook(getContext(), settings.worldBookName, { readOnly: true })');
    assert.equal(read.entries[0].content, data.entries[0].content);
    assert.equal(f.writes.length, 0);
    assert.deepEqual(f.context.chatMetadata, {});
});

test('text-completion source-only generation excludes the current chat', async () => {
    const f = await fixture();
    f.prepareSummary({ nativeRequest: true });
    f.context.mainApi = 'kobold';
    f.context.generate = async () => {
        f.api.onGenerationAfterCommands('quiet', {}, false);
        f.interceptor([], 100000, () => assert.fail('unexpected abort'), 'quiet');
        const payload = { prompt: '当前聊天与预设', max_length: 4096 };
        f.api.onFinalPromptData(payload, false);
        assert.equal(payload.prompt, '仅整理：旧总结正文');
        assert.equal(payload.max_length, 4096);
        return '已合并';
    };
    assert.equal(await f.api.evaluate('requestMainApiSummary(getContext(), "仅整理：旧总结正文", { sourceOnly: true })'), '已合并');
});

test('renaming updates the existing directory entry without copying its history', async () => {
    const f = await fixture();
    f.context.chatMetadata.integrity = 'stable';
    f.api.evaluate('__fixtures.realActivation = prepareArchiveEntries;');
    f.prepareSummary();
    await f.api.runLargeSummary();
    const before = structuredClone(bookEntry(f));
    f.context.chatId = 'renamed-chat';
    await f.api.evaluate('ensureArchive()');
    f.api.evaluate('activateWorldBook = async () => {}; updateWorldBookStatus = async () => {};');
    await f.api.evaluate('__fixtures.realActivation(getContext().chatMetadata.auto_large_summary.archiveId, { reconcileCursor: true })');
    const after = bookEntry(f);
    assert.equal(after.extensions.auto_large_summary.chatName, 'renamed-chat');
    assert.ok(after.comment.includes('renamed-chat'));
    assert.deepEqual(after.extensions.auto_large_summary.records, before.extensions.auto_large_summary.records);
    assert.equal(Object.keys(f.writes.at(-1).data.entries).length, 1);
});

test('branch initialization retries a failed metadata save without duplicating the persisted child', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    f.context.chatId = 'branch-retry';
    const info = await f.api.evaluate('ensureArchive()');
    f.context.saveMetadata = async () => { throw new Error('metadata failure'); };
    await assert.rejects(f.api.evaluate('(async () => initializeBranchArchive(getContext(), await ensureArchive(), __fixtures.book()))()'), /metadata failure/);
    assert.equal(info.archive.branch.pending, true);
    assert.equal(Object.keys(f.writes.at(-1).data.entries).length, 2);
    const writes = f.writes.length;
    f.context.saveMetadata = async () => {};
    await f.api.evaluate('(async () => initializeBranchArchive(getContext(), await ensureArchive(), __fixtures.book()))()');
    assert.equal(info.archive.branch.pending, false);
    assert.equal(info.archive.sourceEnd, 29);
    assert.equal(f.writes.length, writes);
});

test('hide retry reconciles metadata lost after the summary was saved', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.evaluate('ensureArchive()');
    f.context.saveMetadata = async () => { throw new Error('metadata failure'); };
    await f.api.runLargeSummary();
    assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.phase, 'saved');
    Object.assign(f.context.chatMetadata.auto_large_summary, { round: 0, sourceEnd: null, lastSummarizedThrough: -1 });
    f.context.saveMetadata = async () => {};
    await f.api.evaluate('recoverLatestSummary("retry")');
    assert.equal(f.context.chatMetadata.auto_large_summary.round, 1);
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceEnd, 29);
    assert.equal(f.context.chatMetadata.auto_large_summary.lastSummarizedThrough, 9);
    assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.phase, 'complete');
});

test('reloading after undo keeps the empty entry inactive and its message recovery available', async () => {
    const f = await fixture();
    f.prepareSummary();
    await f.api.runLargeSummary();
    await f.api.evaluate('recoverLatestSummary("undo")');
    const g = await fixture();
    g.context.chat = structuredClone(f.context.chat);
    g.context.chatMetadata = structuredClone(f.context.chatMetadata);
    delete g.context.chatMetadata.auto_large_summary.undoAtLength;
    await g.context.saveWorldInfo('喵喵大总结世界书', structuredClone(f.writes.at(-1).data));
    g.api.evaluate('ensureWorldBook = async () => __fixtures.book(); activateWorldBook = async () => {}; updateWorldBookStatus = async () => {};');
    await g.api.evaluate('prepareArchiveEntries(getContext().chatMetadata.auto_large_summary.archiveId, { reconcileCursor: true })');
    assert.equal(bookEntry(g).disable, true);
    assert.equal(g.api.evaluate('currentSummaryEntry.extensions.auto_large_summary.lastOperation.phase'), 'undone');
    assert.equal(g.controls.get('.als-restore').disabled, false);
    assert.equal(g.context.chatMetadata.auto_large_summary.undoAtLength, 30);
    g.prepareSummary();
    await g.api.evaluate('recoverLatestSummary("restore")');
    assert.ok(g.context.chat.every(message => !message.is_system));
});

test('retrying a partially hidden operation after restoration allows the newly hidden messages to be restored again', async () => {
    const f = await fixture();
    f.prepareSummary();
    const execute = f.context.executeSlashCommandsWithOptions.bind(f.context);
    f.context.executeSlashCommandsWithOptions = async () => {
        await execute('/hide 0-4');
        throw new Error('partially hidden');
    };
    await f.api.runLargeSummary();
    f.context.executeSlashCommandsWithOptions = execute;
    await f.api.evaluate('recoverLatestSummary("restore")');
    assert.ok(f.context.chat.every(message => !message.is_system));
    await f.api.evaluate('recoverLatestSummary("retry")');
    assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.messagesRestored, undefined);
    assert.equal(f.context.chat.filter(message => message.is_system).length, 10);
    await f.api.evaluate('recoverLatestSummary("restore")');
    assert.ok(f.context.chat.every(message => !message.is_system));
});

for (const apiMode of ['main', 'secondary']) {
    test(`${apiMode} truncated response never replaces memory or hides messages and remains available for copying`, async () => {
        const f = await fixture({ apiMode, secondaryUrl: 'https://secondary.test/v1', secondaryModel: 'chosen' });
        f.prepareSummary({ nativeRequest: true });
        const originalFetch = f.sandbox.fetch;
        f.sandbox.fetch = async (url, init) => url.includes('/generate')
            ? new Response(JSON.stringify({ choices: [{ message: { content: '未完成的总结正文' }, finish_reason: 'length' }] }))
            : originalFetch(url, init);
        const observerFetch = f.sandbox.fetch;
        f.context.generate = async () => {
            const payload = { type: 'quiet', messages: [{ role: 'user', content: '剧情' }] };
            f.api.onMainApiRequest(payload);
            const response = await f.sandbox.fetch('/api/backends/chat-completions/generate', { body: JSON.stringify(payload) });
            return (await response.json()).choices[0].message.content;
        };
        await f.api.runLargeSummary();
        assert.equal(f.writes.length, 0);
        assert.equal(f.executed.length, 0);
        assert.ok(f.context.chat.every(message => !message.is_system));
        assert.equal(f.api.evaluate('incompleteResults.get(getContext().chatMetadata.auto_large_summary.archiveId).content'), '未完成的总结正文');
        assert.match(f.notices.find(n => n.kind === 'error').args[0], /长度上限/);
        assert.equal(f.sandbox.fetch, observerFetch);
        assert.equal(f.api.state().sendLockDepth, 0);
    });
}

for (const apiMode of ['main', 'secondary']) {
    for (const outcome of ['complete', 'disconnect', 'cancel', 'length', 'switch-chat']) {
        test(`${apiMode} live stream ${outcome}: one request, visible progress, atomic save and safe partial retention`, async () => {
            const f = await fixture({ apiMode, secondaryUrl: 'https://secondary.test/v1', secondaryModel: 'chosen' });
            f.prepareSummary({ nativeRequest: true });
            let controller, calls = 0, cancelled = false;
            const encoder = new TextEncoder();
            const event = value => encoder.encode(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`);
            const partial = '<details><summary>大总结</summary>守卫保管钥匙。';
            const fetchBefore = f.sandbox.fetch;
            f.sandbox.fetch = async (url, init) => {
                if (!url.includes('/generate')) return fetchBefore(url, init);
                calls++;
                assert.equal(JSON.parse(init.body).stream, true);
                assert.equal(JSON.parse(init.body).n, 1);
                return new Response(new ReadableStream({ start(c) {
                    controller = c;
                    c.enqueue(event({ choices: [{ delta: { reasoning_content: '私有推理', content: `<star_cot>内联推理</star_cot>${partial}` } }] }));
                }, cancel() { cancelled = true; } }), { headers: { 'Content-Type': 'text/event-stream' } });
            };
            const ownedFetch = f.sandbox.fetch;
            f.context.generate = async () => {
                const payload = { type: 'quiet', stream: false, messages: [{ role: 'user', content: '成年旅人与守卫约定东门集合。' }] };
                f.api.onMainApiRequest(payload);
                assert.equal(payload.stream, false); // Wire-only override leaves native quiet semantics intact.
                try {
                    const response = await f.sandbox.fetch('/api/backends/chat-completions/generate', { body: JSON.stringify(payload) });
                    return (await response.json()).choices[0].message.content;
                } catch { return ''; } // ST may consume a transport error itself.
            };
            const pending = f.api.runLargeSummary();
            for (let i = 0; i < 100 && !f.api.evaluate('activeRun?.stream?.chars'); i++) await new Promise(resolve => setTimeout(resolve, 2));
            assert.equal(f.api.evaluate('activeRun.stream.text'), partial);
            assert.match(f.controls.get('.als-task-state').textContent, /接收正文/);
            assert.equal(f.controls.get('.als-live-text').value, partial);
            assert.equal(f.writes.length, 0);
            assert.equal(f.executed.length, 0);
            assert.equal(f.context.chat.length, 30);
            if (outcome === 'cancel') f.api.evaluate('cancelCurrentTask()');
            else if (outcome === 'disconnect') controller.close();
            else {
                if (outcome === 'switch-chat') f.setContext({ ...f.context, chatId: 'another-chat', chatMetadata: {} });
                controller.enqueue(event({ choices: [{ delta: { content: '</details>' }, finish_reason: outcome === 'length' ? 'length' : 'stop' }] }));
                controller.enqueue(event('[DONE]'));
                controller.close();
            }
            const result = await pending;
            assert.equal(calls, 1);
            assert.equal(f.sandbox.fetch, ownedFetch);
            assert.equal(f.api.state().sendLockDepth, 0);
            if (outcome === 'complete') {
                assert.equal(result, true);
                assert.equal(bookEntry(f).content, partial + '</details>');
                assert.deepEqual(f.executed, ['/hide 0-9']);
                assert.equal(f.api.evaluate('incompleteResults.size'), 0);
            } else {
                assert.notEqual(result, true);
                assert.equal(f.writes.length, 0);
                assert.equal(f.executed.length, 0);
                assert.ok(f.context.chat.every(message => !message.is_system));
                assert.ok(f.api.evaluate('incompleteResults.get("archive-a").content').startsWith(partial));
                assert.doesNotMatch(f.api.evaluate('incompleteResults.get("archive-a").content'), /推理/);
                if (outcome === 'cancel') assert.equal(cancelled, true);
                if (outcome === 'switch-chat') assert.equal(f.controls.get('.als-incomplete-result').hidden, true);
            }
        });
    }
}

test('summary streaming can be disabled and persists independently of chat streaming', async () => {
    const f = await fixture();
    assert.equal(f.api.state().settings.streamSummary, true);
    f.api.evaluate('settingsDraft.streamSummary = false; scheduleChatSync = async () => {};');
    await f.api.saveSettingsDraft();
    assert.equal(f.savedPreferences.at(-1).auto_large_summary.streamSummary, false);
    const loaded = await fixture(f.savedPreferences.at(-1).auto_large_summary);
    assert.equal(loaded.api.state().settings.streamSummary, false);
    loaded.prepareSummary({ nativeRequest: true });
    const realFetch = loaded.sandbox.fetch;
    let calls = 0;
    loaded.sandbox.fetch = async (url, init) => {
        if (!url.includes('/generate')) return realFetch(url, init);
        calls++;
        assert.equal(JSON.parse(init.body).stream, false);
        return new Response(JSON.stringify({ choices: [{ message: { content: '完整总结' }, finish_reason: 'stop' }] }));
    };
    loaded.context.generate = async () => {
        const payload = { type: 'quiet', messages: [{ role: 'user', content: '资料' }] };
        loaded.api.onMainApiRequest(payload);
        const response = await loaded.sandbox.fetch('/api/backends/chat-completions/generate', { body: JSON.stringify(payload) });
        return (await response.json()).choices[0].message.content;
    };
    assert.equal(await loaded.api.runLargeSummary(), true);
    assert.equal(calls, 1);
});

test('provider stop metadata distinguishes incomplete, filtered and completed output', async () => {
    const f = await fixture();
    for (const response of [
        { stop_reason: 'max_tokens' }, { candidates: [{ finishReason: 'MAX_TOKENS' }] },
        { choices: [{ finish_reason: 'content_filter' }] }, { status: 'incomplete' },
        { choices: [{ message: { refusal: 'refused' } }] }, { promptFeedback: { blockReason: 'SAFETY' } },
    ]) {
        f.sandbox.__fixtures.response = response;
        assert.ok(f.api.evaluate('completionFailure(__fixtures.response)'));
    }
    assert.equal(f.api.evaluate('completionFailure({choices:[{finish_reason:"stop"}]})'), null);
    assert.equal(f.api.evaluate('completionFailure({text:"legacy provider"})'), null);
});

for (const failure of ['budget', 'other-book', 'regex', 'final-prompt', 'unsupported', 'html-preview']) {
    test(`injection ${failure} failure keeps original messages visible and permits a verified hide retry`, async () => {
        const f = await fixture();
        f.api.evaluate('__fixtures.verifyInjection = verifySummaryInjection;');
        f.prepareSummary();
        f.api.evaluate('verifySummaryInjection = __fixtures.verifyInjection;');
        let healthy = false;
        if (failure === 'html-preview') {
            f.api.evaluate(`prepareChatPreview = async (context, messages) => ({ messages, chat_completion_source: 'custom', custom_prompt_post_processing: context.previewHealthyForTest ? 'none' : 'strict' });`);
            const normalFetch = f.sandbox.fetch;
            f.sandbox.fetch = async (url, init) => url.endsWith('/process')
                ? new Response('<!DOCTYPE html><html>fallback page</html>') : normalFetch(url, init);
        }
        f.context.generate = async (_type, _options, dryRun) => {
            assert.equal(dryRun, true);
            const entry = structuredClone(bookEntry(f));
            const candidate = { ...entry, world: !healthy && failure === 'other-book' ? '其他书' : f.api.state().settings.worldBookName };
            const entries = new Map(!healthy && failure === 'budget' ? [] : [['entry', candidate]]);
            await f.context.eventSource.emit(f.context.eventTypes.WORLDINFO_SCAN_DONE, { activated: { entries } });
            const prompt = !healthy && failure === 'final-prompt' ? '没有总结的提示词' : `预设\n${entry.content}\n聊天`;
            f.api.onFinalPromptData({ prompt: failure === 'html-preview' ? [{ role: 'user', content: prompt }] : prompt }, true);
        };
        f.context.stripSummaryForTest = failure === 'regex';
        if (failure === 'unsupported') delete f.context.eventTypes.WORLDINFO_SCAN_DONE;
        await f.api.runLargeSummary();
        assert.equal(f.executed.length, 0);
        assert.ok(f.context.chat.every(message => !message.is_system));
        assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.phase, 'saved');
        assert.equal(f.api.state().sendLockDepth, 0);
        assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false);
        healthy = true;
        f.context.previewHealthyForTest = true;
        f.context.stripSummaryForTest = false;
        f.context.eventTypes.WORLDINFO_SCAN_DONE = 'worldinfo-scan-done';
        f.api.evaluate('requestMainApiSummary = async () => { throw new Error("retry must not generate"); };');
        await f.api.evaluate('recoverLatestSummary("retry")');
        assert.deepEqual(f.executed, ['/hide 0-9']);
        assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.phase, 'complete');
        assert.equal(f.handlers.get('worldinfo-scan-done')?.size ?? 0, 0);
    });
}

test('successful injection confirmation precedes native hiding without mutating chat for the preview', async () => {
    const f = await fixture();
    f.api.evaluate('__fixtures.verifyInjection = verifySummaryInjection;');
    f.prepareSummary();
    f.api.evaluate('verifySummaryInjection = __fixtures.verifyInjection;');
    let previews = 0;
    f.context.generate = async (_type, _options, dryRun) => {
        assert.equal(dryRun, true);
        assert.ok(f.context.chat.every(message => !message.is_system));
        assert.equal(f.executed.length, 0);
        const entry = { ...bookEntry(f), world: f.api.state().settings.worldBookName };
        await f.context.eventSource.emit('worldinfo-scan-done', { activated: { entries: new Map([['entry', entry]]) } });
        f.api.onFinalPromptData({ prompt: entry.content }, true);
        previews++;
    };
    assert.equal(await f.api.runLargeSummary(), true);
    assert.equal(previews, 1);
    assert.deepEqual(f.executed, ['/hide 0-9']);
});

test('failed settings persistence restores the original book and preserves unrelated content', async () => {
    const f = await fixture();
    const original = { entries: { 0: ownedSummaryEntry(0, 'archive-a'), 1: { uid: 1, content: '手写条目', disable: false } } };
    await f.context.saveWorldInfo('喵喵大总结世界书', original);
    await f.api.evaluate('ensureArchive()');
    f.api.evaluate('activateWorldBook = async () => {}; updateWorldBookStatus = async () => {}; settingsDraft.worldBookName = "replacement-book";');
    f.context.suppressSaveConfirmation = true;
    await f.api.saveSettingsDraft();
    assert.equal(f.api.state().settings.worldBookName, '喵喵大总结世界书');
    assert.equal(f.api.evaluate('settingsDraft.worldBookName'), 'replacement-book');
    const restored = f.writes.at(-1).data;
    assert.equal(restored.entries[0].disable, true, 'stored off like every summary entry');
    assert.deepEqual(litUids(f), [0]);
    assert.equal(restored.entries[0].content, original.entries[0].content);
    assert.deepEqual(restored.entries[1], original.entries[1]);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('cancelling a stalled save verification aborts its fetch, unlocks sending, and waits for reconciliation before automatic retries', { timeout: 1500 }, async () => {
    const f = await fixture();
    f.prepareSummary();
    let entered;
    const reachedRead = new Promise(resolve => { entered = resolve; });
    const normalFetch = f.sandbox.fetch;
    f.sandbox.fetch = async (_url, init) => {
        assert.ok(init.signal);
        entered();
        return await new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    };
    const running = f.api.runLargeSummary();
    await reachedRead;
    f.api.evaluate('cancelCurrentTask()');
    await running;
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.api.state().runInProgress, false);
    assert.equal(f.executed.length, 0);
    assert.ok(f.writes.length > 0, 'a completed write is preserved');
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false);
    f.sandbox.fetch = normalFetch;
    const saved = bookEntry(f);
    f.sandbox.__fixtures.saved = saved;
    await f.api.evaluate('reconcileArchiveMetadata(getContext().chatMetadata.auto_large_summary, __fixtures.saved); currentSummaryEntry = __fixtures.saved;');
    assert.equal(f.context.chatMetadata.auto_large_summary.pendingSummarySave, undefined);
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false, 'saved-but-unhidden operation still blocks automatic retries');
});

test('read timeout covers response-body consumption as well as response headers', { timeout: 1000 }, async () => {
    const f = await fixture();
    f.sandbox.fetch = async (_url, init) => ({ ok: true, text: () => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    }) });
    await assert.rejects(f.api.evaluate('fetchJson("/read-test", {}, { timeoutMs: 15 })'), error => error.name === 'TimeoutError');
});

test('one summary reuses its initial book while retaining fresh conflict reads and both save confirmations', async () => {
    const f = await fixture();
    let reads = 0;
    let lists = 0;
    const fetch = f.sandbox.fetch;
    f.sandbox.fetch = async (url, init) => { if (url === '/api/worldinfo/get') reads++; return await fetch(url, init); };
    f.context.getWorldInfoNames = () => [f.api.state().settings.worldBookName];
    f.context.updateWorldInfoList = async () => { lists++; };
    f.api.evaluate('requestMainApiSummary = async () => "总结"; waitForCurrentGeneration = async () => true; activateWorldBook = async () => {}; updateWorldBookStatus = async () => {}; renderDirectory = async () => {}; verifySummaryInjection = async () => {};');
    assert.equal(await f.api.runLargeSummary(), true);
    assert.equal(reads, 5);
    assert.equal(lists, 0, 'a listed book must not trigger the heavy settings-bundle refresh');
    assert.equal(f.writes.length, 2);
    assert.deepEqual(f.executed, ['/hide 0-9']);
});

test('progress rendering does not rehash retained memory, and source edits still invalidate the choice', async () => {
    const f = await fixture();
    await prepareChangedMemory(f);
    assert.equal(await f.api.evaluate('retainCurrentMemory()'), true);
    let reads = 0;
    f.context.chat[0].extra = { get reasoning() { reads++; return null; } };
    for (let i = 0; i < 20; i++) f.api.evaluate('syncActionState()');
    assert.equal(reads, 0, 'rendering must not scan source fingerprints on every progress tick');
    f.context.chat[0].mes = '再次修改已确认的剧情';
    f.api.evaluate('onChatContentChanged()');
    assert.ok(reads > 0);
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceChanged, true);
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceChangeAcknowledgement, undefined);
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false);
});

test('world-book status reuses an explicitly refreshed list but manual refresh still reads it', async () => {
    const f = await fixture();
    const label = { textContent: '' };
    f.controls.set('.als-book-status', label);
    let reads = 0;
    f.context.updateWorldInfoList = async () => { reads++; };
    await f.api.evaluate('updateWorldBookStatus({refresh:false})');
    assert.equal(reads, 0);
    assert.match(label.textContent, /还没建好/);
    await f.api.evaluate('updateWorldBookStatus()');
    assert.equal(reads, 1);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    f.context.getWorldInfoNames = () => gate;
    label.textContent = '新的世界书状态';
    const pending = f.api.evaluate('updateWorldBookStatus({refresh:false})');
    f.api.evaluate('settings.worldBookName = "另一世界书"');
    release([]);
    await pending;
    assert.equal(label.textContent, '新的世界书状态', 'an old response cannot replace a new book status');
});

test('entry maintenance groups many archives without repeatedly traversing the full world book', async () => {
    const f = await fixture();
    await f.api.evaluate('ensureArchive()');
    const entries = {};
    for (let i = 0; i < 200; i++) {
        const id = i ? `archive-${i}` : 'archive-a';
        entries[i * 2] = ownedSummaryEntry(i * 2, id);
        entries[i * 2 + 1] = ownedSummaryEntry(i * 2 + 1, id);
        const meta = entries[i * 2 + 1].extensions.auto_large_summary;
        meta.round = 2;
        meta.records[0].round = 2;
    }
    entries[999] = { uid: 999, content: '手写世界书', constant: true, disable: false };
    let traversals = 0;
    f.sandbox.__fixtures.groupBook = { entries: new Proxy(entries, {
        ownKeys(target) { traversals++; return Reflect.ownKeys(target); },
    }) };
    const save = f.context.saveWorldInfo;
    f.context.saveWorldInfo = (name, data) => save(name, JSON.parse(JSON.stringify(data)));
    f.api.evaluate('activateWorldBook = async () => {}; updateWorldBookStatus = async () => {};');
    await f.api.evaluate('prepareArchiveEntries("archive-a", {bookData: __fixtures.groupBook})');
    assert.ok(traversals < 20, `full-book traversals should not grow with archives: ${traversals}`);
    const saved = f.sandbox.__fixtures.book().entries;
    assert.equal(Object.keys(saved).length, 201);
    assert.equal(saved[0].extensions.auto_large_summary.records.length, 2);
    assert.ok([0, 2].every(uid => saved[uid].disable && !saved[uid].constant));
    assert.equal(saved[999].content, '手写世界书');
    assert.equal(saved[999].disable, false);
});

function prepareLongSummary(f) {
    f.prepareSummary();
    f.context.chat = Array.from({ length: 6 }, (_, index) => ({ mes: `事件${index}：` + '长剧情。'.repeat(1500),
        name: index % 2 ? '角色 A' : '用户', is_user: !(index % 2), is_system: false }));
    f.context.getTokenCountAsync = async text => text.length;
}

function assertSingleOverflow(f, limit) {
    const status = f.controls.get('.als-status').textContent;
    assert.match(status, /一次总结.*未发送.*自动分段/);
    assert.ok(status.includes(limit.toLocaleString()), status);
    assert.equal(f.api.evaluate('summaryJob("archive-a")'), null, 'no empty progress to discard before retry');
    assert.equal(f.api.evaluate('summaryJobStore.read("archive-a")'), null, 'no stale progress after reload');
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.writes.length, 0);
    assert.deepEqual(f.executed, []);
    assert.ok(f.context.chat.every(message => !message.is_system));
}

for (const manual of [false, true]) {
    test(`single summary stops before generation and can be retried with more context (manual=${manual})`, async () => {
        const f = await fixture({ keepRecent: 2, batchInputTokens: 4000 });
        prepareLongSummary(f);
        f.context.mainApi = 'openai';
        f.context.chatCompletionSettings = { openai_max_context: 34000, openai_max_tokens: 2000 };
        f.api.evaluate(`__fixtures.calls = []; requestMainApiSummary = async (_, prompt, options) => {
            __fixtures.calls.push(options.sourceOnly);
            return '一次整理完成';
        };`);
        assert.notEqual(await f.api.runLargeSummary({ manual }), true);
        assertSingleOverflow(f, 32000);
        assert.equal(f.sandbox.__fixtures.calls.length, 0);
        if (!manual) assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false);

        // The chat alone is over 35k. Neither the old cap nor the 30% reserve applies.
        f.context.chatCompletionSettings.openai_max_context = 52000;
        assert.equal(await f.api.runLargeSummary({ manual: true }), true);
        assert.deepEqual(Array.from(f.sandbox.__fixtures.calls), [false]);
        assert.equal(bookEntry(f).content, '一次整理完成');
        assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), true);
    });
}

test('a stopped single summary keeps its source range and sends the previous memory once when merging', async () => {
    const f = await fixture({ mode: 'merged' });
    f.prepareSummary();
    f.api.evaluate(`requestMainApiSummary = async () => '旧记忆';`);
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    f.context.chat.push({ mes: '中断前的新增剧情', is_system: false });
    f.api.evaluate(`requestMainApiSummary = async () => { cancelCurrentTask(); return '未完成'; };`);
    assert.notEqual(await f.api.runLargeSummary({ manual: true }), true);
    f.context.chat.push({ mes: '中断后才有的剧情', is_system: false });
    f.api.evaluate(`settings.summaryStrategy = 'segmented';
        __fixtures.calls = []; requestMainApiSummary = async (_, prompt, options) => {
            __fixtures.calls.push({ prompt, sourceOnly: options.sourceOnly });
            return '合并完成';
        };`);
    assert.equal(await f.api.evaluate('resumeSummaryJob()'), true);
    const calls = f.sandbox.__fixtures.calls;
    assert.equal(calls.length, 1);
    assert.ok(calls[0].sourceOnly);
    assert.match(calls[0].prompt, /旧记忆/);
    assert.match(calls[0].prompt, /中断前的新增剧情/);
    assert.doesNotMatch(calls[0].prompt, /中断后才有的剧情/);
    assert.equal(bookEntry(f).extensions.auto_large_summary.sourceEnd, 30);
});

test('a provider context rejection stops after one request and lets the user change models', async () => {
    const f = await fixture();
    f.prepareSummary({ nativeRequest: true });
    const fetch = f.sandbox.fetch;
    let calls = 0;
    f.sandbox.fetch = async (url, init) => {
        if (!url.endsWith('/generate')) return fetch(url, init);
        calls++;
        return new Response(JSON.stringify({ error: { code: 'context_length_exceeded' } }), { status: 400 });
    };
    f.context.generate = async () => {
        const payload = { type: 'quiet', messages: [{ role: 'user', content: 'source' }] };
        f.api.onMainApiRequest(payload);
        return f.sandbox.fetch('/api/backends/chat-completions/generate', { body: JSON.stringify(payload) });
    };
    assert.notEqual(await f.api.runLargeSummary({ manual: true }), true);
    assert.equal(calls, 1);
    assert.match(f.controls.get('.als-status').textContent, /模型.*上下文.*自动分段/);
    assert.doesNotMatch(f.controls.get('.als-status').textContent, /未发送/);
    assert.equal(f.api.evaluate('summaryJob("archive-a")'), null);
    assert.equal(f.writes.length, 0);
    assert.deepEqual(f.executed, []);
});

test('segmented stop survives reload, resumes only incomplete steps, and commits one undoable operation', async () => {
    const storage = new Map();
    const f = await fixture({ keepRecent: 2, summaryStrategy: 'segmented' }, storage);
    prepareLongSummary(f);
    f.api.evaluate(`__fixtures.calls = 0; requestMainApiSummary = async (_, prompt, options) => {
        if (!options.sourceOnly) throw new Error('large chat must use bounded source');
        __fixtures.calls++;
        if (__fixtures.calls === 2) { cancelCurrentTask(); return 'unfinished'; }
        return 'completed first segment';
    };`);
    await f.api.runLargeSummary({ manual: true });
    const pending = f.api.evaluate('summaryJob("archive-a")');
    assert.equal(pending.steps.length, 1);
    assert.equal(pending.result, null);
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false, 'a stopped job must not restart automatically');

    const g = await fixture({ keepRecent: 2 }, storage);
    prepareLongSummary(g);
    assert.equal(g.api.state().settings.summaryStrategy, 'single', 'new settings do not change a pending task');
    g.context.chatMetadata = structuredClone(f.context.chatMetadata);
    g.context.chat.push({ mes: 'NEW MESSAGE AFTER STOP', name: '用户', is_user: true, is_system: false });
    for (const selector of ['.als-hide-count', '.als-keep-count', '.als-keep-range']) g.controls.set(selector, { textContent: '' });
    g.api.evaluate('syncActionState()');
    assert.match(g.controls.get('.als-action-context').textContent, /仍按自动分段/);
    assert.equal(g.controls.get('.als-hide-count').textContent, '4 条');
    assert.equal(g.controls.get('.als-keep-count').textContent, '3 条');
    g.api.evaluate(`__fixtures.calls = 0; requestMainApiSummary = async (_, prompt, options) => {
        if (prompt.includes('NEW MESSAGE AFTER STOP')) throw new Error('new messages belong to next task');
        if (!options.sourceOnly) throw new Error('must keep source range');
        __fixtures.calls++;
        if (prompt.includes('【本轮笔记 1】')) {
            if (!prompt.includes('completed first segment') || !prompt.includes('completed remaining segment')) throw new Error('missing notes');
            return 'single consolidated addition';
        }
        return 'completed remaining segment';
    };`);
    assert.equal(await g.api.evaluate('resumeSummaryJob()'), true);
    assert.equal(g.api.evaluate('__fixtures.calls'), pending.total - 1 + 1, 'remaining segments and one consolidation');
    const entry = bookEntry(g);
    assert.equal(entry.content, 'single consolidated addition');
    assert.equal(entry.extensions.auto_large_summary.records.length, 1);
    assert.equal(entry.extensions.auto_large_summary.sourceEnd, 5);
    assert.deepEqual(g.executed, ['/hide 0-3']);
    assert.equal(g.api.evaluate('summaryJob("archive-a")'), null);
    await g.api.evaluate('recoverLatestSummary("undo-restore")');
    assert.ok(g.context.chat.every(message => !message.is_system));
    assert.equal(bookEntry(g).content, '');
    assert.equal(bookEntry(g).extensions.auto_large_summary.records.length, 1);
});

test('discarding a reloaded interrupted job clears stored progress without model calls or changing saved memory or visibility', async () => {
    const storage = new Map();
    const f = await fixture({ keepRecent: 2, summaryStrategy: 'segmented' }, storage);
    prepareLongSummary(f);
    f.api.evaluate(`__fixtures.calls = 0; requestMainApiSummary = async () => {
        if (++__fixtures.calls === 2) { cancelCurrentTask(); return 'unfinished'; }
        return 'first complete segment';
    };`);
    await f.api.runLargeSummary({ manual: true });
    const g = await fixture({ keepRecent: 2 }, storage);
    prepareLongSummary(g);
    g.context.chatMetadata = structuredClone(f.context.chatMetadata);
    const before = JSON.stringify(g.context.chat);
    g.api.evaluate(`requestMainApiSummary = async () => { throw new Error('discard must never call the model'); };`);
    assert.equal(g.api.evaluate('summaryJob("archive-a").steps.length'), 1);
    assert.equal(await g.api.evaluate('discardSummaryProgress("archive-a", summaryJob("archive-a"))'), true);
    assert.equal(g.api.evaluate('summaryJob("archive-a")'), null);
    assert.equal(g.writes.length, 0);
    assert.equal(g.executed.length, 0);
    assert.equal(JSON.stringify(g.context.chat), before);
    assert.equal(g.api.state().sendLockDepth, 0);
    assert.equal(g.api.evaluate('canSummarize(getContext(), true)'), true);
    const h = await fixture({}, storage);
    assert.equal(h.api.evaluate('summaryJob("archive-a")'), null);
});

test('discard reconciles a failed save with the actual worldbook and allows a fresh summary', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.context.saveWorldInfo = async () => { throw new Error('write unavailable'); };
    await f.api.runLargeSummary();
    assert.equal(f.context.chatMetadata.auto_large_summary.pendingSummarySave, true);
    assert.equal(f.api.evaluate('summaryJob("archive-a").result.length > 0'), true);
    assert.equal(await f.api.evaluate('discardSummaryProgress("archive-a", summaryJob("archive-a"))'), true);
    assert.equal(f.context.chatMetadata.auto_large_summary.pendingSummarySave, undefined);
    assert.equal(f.context.chatMetadata.auto_large_summary.lastSummarizedThrough, -1);
    assert.equal(f.api.evaluate('summaryJob("archive-a")'), null);
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), true);
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.executed.length, 0);
});

test('discard retains progress and explains the failure if browser deletion does not take effect', async () => {
    const f = await fixture({ keepRecent: 2, summaryStrategy: 'segmented' });
    prepareLongSummary(f);
    f.api.evaluate(`requestMainApiSummary = async () => { cancelCurrentTask(); return 'unfinished'; };`);
    await f.api.runLargeSummary({ manual: true });
    const job = f.api.evaluate('summaryJob("archive-a")');
    f.sandbox.localStorage.removeItem = () => {};
    assert.equal(await f.api.evaluate('discardSummaryProgress("archive-a", summaryJob("archive-a"))'), false);
    assert.equal(f.api.evaluate('summaryJob("archive-a")'), job);
    assert.match(f.controls.get('.als-status').textContent, /无法删除本地进度/);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('discarding a failed new save preserves the previous saved summary and its hidden floors', async () => {
    const f = await fixture();
    f.prepareSummary();
    assert.equal(await f.api.runLargeSummary(), true);
    const previous = JSON.stringify(f.sandbox.__fixtures.book());
    f.context.chat.push(...Array.from({ length: 8 }, (_, i) => ({ mes: `后续 ${i}`, is_system: false })));
    const visibility = f.context.chat.map(message => message.is_system);
    f.context.saveWorldInfo = async () => { throw new Error('new write unavailable'); };
    await f.api.runLargeSummary({ manual: true });
    assert.equal(f.context.chatMetadata.auto_large_summary.pendingSummarySave, true);
    const writes = f.writes.length;
    assert.equal(await f.api.evaluate('discardSummaryProgress("archive-a", summaryJob("archive-a"))'), true);
    assert.equal(JSON.stringify(f.sandbox.__fixtures.book()), previous);
    assert.deepEqual(f.context.chat.map(message => message.is_system), visibility);
    assert.equal(f.writes.length, writes);
    assert.equal(f.context.chatMetadata.auto_large_summary.pendingSummarySave, undefined);
    assert.equal(f.context.chatMetadata.auto_large_summary.round, 1);
});

test('discard retains the pending result when its uncertain worldbook write cannot be checked', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.context.saveWorldInfo = async () => { throw new Error('write unavailable'); };
    await f.api.runLargeSummary();
    const job = f.api.evaluate('summaryJob("archive-a")');
    f.context.updateWorldInfoList = async () => { throw new Error('book unavailable'); };
    assert.equal(await f.api.evaluate('discardSummaryProgress("archive-a", summaryJob("archive-a"))'), false);
    assert.equal(f.api.evaluate('summaryJob("archive-a")'), job);
    assert.equal(f.context.chatMetadata.auto_large_summary.pendingSummarySave, true);
    assert.match(f.controls.get('.als-status').textContent, /book unavailable/);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('discard refuses the old confirmation after switching to another chat', async () => {
    const f = await fixture({ keepRecent: 2, summaryStrategy: 'segmented' });
    prepareLongSummary(f);
    f.api.evaluate(`requestMainApiSummary = async () => { cancelCurrentTask(); return 'unfinished'; };`);
    await f.api.runLargeSummary({ manual: true });
    const job = f.api.evaluate('summaryJob("archive-a")');
    f.setContext({ ...f.context, chatId: 'other', chatMetadata: { auto_large_summary: { archiveId: 'archive-b' } } });
    assert.equal(await f.api.evaluate('discardSummaryProgress("archive-a", summaryJob("archive-a"))'), false);
    assert.equal(f.api.evaluate('summaryJob("archive-a")'), job);
    assert.match(f.controls.get('.als-status').textContent, /聊天或总结任务已变化/);
});

for (const [change, reason] of [
    ['source', /第 0–5 层的原文/], ['visibility', /第 0–5 层的楼层显隐/], ['settings', /模板/],
    ['worldbook', /世界书名称或这份总结/], ['model', /模型、线路/], ['budget', /输入预算/],
]) test(`stopped summary rejects changed ${change} without new model calls`, async () => {
    const f = await fixture({ keepRecent: 2, summaryStrategy: 'segmented' });
    prepareLongSummary(f);
    f.api.evaluate(`__fixtures.calls = 0; requestMainApiSummary = async () => {
        __fixtures.calls++; if (__fixtures.calls === 2) throw new Error('network failure'); return 'first segment';
    };`);
    await f.api.runLargeSummary();
    const calls = f.api.evaluate('__fixtures.calls');
    if (change === 'source') f.context.chat[0].mes += 'edited';
    if (change === 'visibility') f.context.chat[0].is_system = true;
    if (change === 'settings') f.api.evaluate('settings.prompt += " changed";');
    if (change === 'worldbook') await f.context.saveWorldInfo('test', { entries: { 0: ownedSummaryEntry(0, 'archive-a') } });
    if (change === 'model') f.context.chatCompletionSettings = { custom_model: 'different' };
    if (change === 'budget') f.api.evaluate('settings.batchInputTokens += 100;');
    const beforeWrites = f.writes.length;
    await f.api.evaluate('resumeSummaryJob()');
    assert.equal(f.api.evaluate('__fixtures.calls'), calls);
    assert.equal(f.writes.length, beforeWrites);
    assert.equal(f.executed.length, 0);
    assert.ok(f.api.evaluate('summaryJob("archive-a")'));
    assert.match(f.controls.get('.als-status').textContent, reason);
});

test('a resumed segmented summary accepts new retention and hide choices without regenerating completed steps', async () => {
    const storage = new Map();
    const f = await fixture({ keepRecent: 2, summaryStrategy: 'segmented' }, storage);
    prepareLongSummary(f);
    f.api.evaluate(`requestMainApiSummary = async (_, prompt) => {
        if (__fixtures.first) throw new Error('stopped');
        __fixtures.first = prompt;
        return '第一份笔记';
    };`);
    await f.api.runLargeSummary({ manual: true });
    const g = await fixture({ keepRecent: 4, streamSummary: false }, storage);
    prepareLongSummary(g);
    g.context.chatMetadata = structuredClone(f.context.chatMetadata);
    g.sandbox.__fixtures.first = f.sandbox.__fixtures.first;
    g.api.evaluate(`requestMainApiSummary = async (_, prompt) => {
        if (prompt === __fixtures.first) throw new Error('duplicate generation');
        return prompt.includes('第一份笔记') ? '合并完成' : '后续笔记';
    };`);
    assert.equal(await g.api.evaluate('resumeSummaryJob({hideAfter:false})'), true);
    assert.equal(bookEntry(g).content, '合并完成');
    assert.equal(bookEntry(g).extensions.auto_large_summary.sourceEnd, 5);
    assert.deepEqual(g.executed, []);
});

for (const packed of [false, true]) test(`version 1 progress still checks the original ${packed ? 'packed' : 'balanced'} signature`, async () => {
    const { summaryConnectionSignature } = await import('../modules/summary-job.js');
    const { textDigest, historyDigest } = await import('../modules/summary-model.js');
    const storage = new Map();
    const f = await fixture({ inputCap: 'safe', inputCapTokens: 12000 }, storage);
    f.prepareSummary();
    await f.api.evaluate('ensureArchive()');
    const s = f.api.state().settings;
    const signature = textDigest(JSON.stringify([historyDigest(f.context.chat), f.context.chat.map(m => m.is_system),
        null, 'summary', s.mode, s.prompt, s.keepRecent, null, packed ? 'custom' : 'safe', packed ? 24000 : 12000,
        s.apiMode, s.secondaryUrl, s.secondaryModel, s.instructionPosition, s.instructionDepth, s.instructionRole,
        s.worldBookName, summaryConnectionSignature(f.context)]));
    storage.set('meow-large-summary-job-v1:archive-a', JSON.stringify({
        version: 1, id: 'before-upgrade', archiveId: 'archive-a', signature, sourceEnd: 29,
        operation: 'summary', modeOverride: null, promptOverride: null, compressTarget: null,
        hideEnd: 9, steps: [], result: '旧任务正文', ...(packed ? { batchInputTokens: 24000 } : {}),
    }));
    f.api.evaluate('summaryJobs.clear(); requestMainApiSummary = async () => { throw new Error("unexpected generation"); };');
    f.context.chat[0].is_system = true;
    assert.notEqual(await f.api.evaluate('resumeSummaryJob()'), true);
    assert.match(f.controls.get('.als-status').textContent, /旧版进度/);
    f.context.chat[0].is_system = false;
    assert.equal(await f.api.evaluate('resumeSummaryJob()'), true);
    assert.equal(bookEntry(f).content, '旧任务正文');
});

for (const change of ['none', 'source', 'visibility', 'destination']) test(`save retry offline with changed ${change} checks the original source and destination`, async () => {
    const storage = new Map();
    const f = await fixture({ apiMode: 'external', mode: 'incremental' }, storage);
    f.prepareSummary();
    f.sandbox.window.MeowLargeSummary.setExternalRoute({ id: 'test', label: 'test',
        resolve: async () => ({ chat_completion_source: 'custom', model: 'test' }) });
    f.context.saveWorldInfo = async () => { throw new Error('write failed'); };
    f.api.evaluate('requestMainApiSummary = async () => "保留上次的正文";');
    await f.api.runLargeSummary({ manual: true });
    assert.equal(f.api.evaluate('summaryJob("archive-a").result'), '保留上次的正文');

    const g = await fixture({ apiMode: 'external', promptStyle: 'memory', mode: 'merged', keepRecent: 7 }, storage);
    g.prepareSummary();
    g.context.chatMetadata = structuredClone(f.context.chatMetadata);
    g.api.evaluate(`reconcileArchiveMetadata(getContext().chatMetadata.auto_large_summary, null);
        settings.prompt = '';
        requestMainApiSummary = async () => { throw new Error('must not regenerate'); };
        resolveExternalRoute = async () => { throw new Error('must not connect'); };`);
    g.context.substituteParamsExtended = () => { throw new Error('must not rerun macros'); };
    if (change === 'destination') await g.context.saveWorldInfo('test', { entries: { 0: ownedSummaryEntry(0, 'archive-a') } });
    if (change === 'source') g.context.chat[10].mes += 'changed';
    if (change === 'visibility') g.context.chat[27].is_system = true;
    const writes = g.writes.length;
    const result = await g.api.evaluate('resumeSummaryJob()');
    if (change === 'none') {
        assert.equal(result, true);
        assert.equal(bookEntry(g).content, '保留上次的正文');
        const record = bookEntry(g).extensions.auto_large_summary.records.at(-1);
        assert.equal(record.mode, 'incremental');
        assert.equal(record.promptStyle, 'traditional');
        assert.deepEqual(g.executed, ['/hide 0-22']);
    } else {
        assert.notEqual(result, true);
        assert.equal(g.writes.length, writes);
        assert.deepEqual(g.executed, []);
        assert.equal(g.api.evaluate('summaryJob("archive-a").result'), '保留上次的正文');
        assert.match(g.controls.get('.als-status').textContent, /原文或候选回复|楼层显隐|世界书名称/);
    }
});

test('complete output retries an unsuccessful write without another model request', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.api.evaluate(`__fixtures.calls = 0; requestMainApiSummary = async () => { __fixtures.calls++; return 'complete output'; };`);
    const save = f.context.saveWorldInfo;
    f.context.saveWorldInfo = async () => { throw new Error('write unavailable'); };
    await f.api.runLargeSummary();
    assert.equal(f.api.evaluate('summaryJob("archive-a").result'), 'complete output');
    assert.equal(f.context.chatMetadata.auto_large_summary.pendingSummarySave, true);
    assert.equal(f.executed.length, 0);
    f.context.saveWorldInfo = save;
    f.api.evaluate('reconcileArchiveMetadata(getContext().chatMetadata.auto_large_summary, null)');
    assert.equal(await f.api.evaluate('resumeSummaryJob()'), true);
    assert.equal(f.api.evaluate('__fixtures.calls'), 1);
    assert.deepEqual(f.executed, ['/hide 0-9']);
});

test('confirmed write reconciles a stale browser job instead of repeating the model request', async () => {
    const storage = new Map();
    const f = await fixture({}, storage);
    f.prepareSummary();
    const remove = f.sandbox.localStorage.removeItem;
    f.sandbox.localStorage.removeItem = key => {
        if (key.startsWith('meow-large-summary-job')) throw new Error('storage unavailable');
        remove(key);
    };
    assert.equal(await f.api.runLargeSummary(), true);
    assert.ok([...storage.keys()].some(key => key.startsWith('meow-large-summary-job')));
    const g = await fixture({}, storage);
    g.context.chatMetadata = structuredClone(f.context.chatMetadata);
    g.sandbox.__fixtures.saved = structuredClone(bookEntry(f));
    assert.ok(g.api.evaluate('summaryJob("archive-a")'));
    g.api.evaluate('reconcileArchiveMetadata(getContext().chatMetadata.auto_large_summary, __fixtures.saved)');
    assert.equal(g.api.evaluate('summaryJob("archive-a")'), null);
});

test('silent native model requests time out, release controls and retain a retryable job', {timeout:1500}, async () => {
    const f = await fixture();
    f.prepareSummary({nativeRequest:true});
    f.sandbox.setTimeout = (callback, ms, ...args) => setTimeout(callback, ms === 300000 ? 15 : ms, ...args);
    const normalFetch = f.sandbox.fetch;
    let aborted = false, stopped = false;
    f.context.stopGeneration = () => { stopped = true; };
    f.sandbox.fetch = async (url, init) => {
        if (!url.endsWith('/generate')) return normalFetch(url, init);
        return await new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => {
            aborted = true; reject(init.signal.reason);
        }, {once:true}));
    };
    f.context.generate = async () => {
        const payload = {type:'quiet',messages:[{role:'user',content:'source'}]};
        f.api.onMainApiRequest(payload);
        return await f.sandbox.fetch('/api/backends/chat-completions/generate', {body:JSON.stringify(payload)});
    };
    await f.api.runLargeSummary();
    assert.ok(aborted && stopped);
    assert.equal(f.api.state().sendLockDepth, 0);
    assert.equal(f.writes.length, 0);
    assert.equal(f.executed.length, 0);
    assert.ok(f.api.evaluate('summaryJob("archive-a")'));
    assert.match(f.controls.get('.als-status').textContent, /5 分钟/);
});

// ── 1.6.0：单次输入上限、压缩总结、MoM 大总结风格、单次模板 ──

test('one numeric batch budget migrates once, can be edited independently, and respects host headroom', async () => {
    for (const [mode, expected] of [['safe', 24000], ['seg60k', 60000], ['context', 100000], ['custom', 83001]]) {
        const f = await fixture({ inputCap: mode, inputCapTokens: 83001, threshold: 80000 });
        assert.equal(f.api.state().settings.summaryStrategy, 'single');
        assert.equal(f.api.state().settings.batchInputTokens, expected);
        assert.equal(f.api.evaluate('summaryInputBudget(null)'), expected);
        assert.equal(f.api.evaluate('summaryInputBudget(20000)'), 14000);
        assert.equal(f.api.evaluate('summaryInputBudget(null, true)'), 60000, 'pre-upgrade automatic job');
        assert.equal(f.api.evaluate('summaryInputBudget(1000000, true)'), 700000);
        f.api.evaluate('settingsDraft.batchInputTokens = 92001; scheduleChatSync = async () => {};');
        await f.api.saveSettingsDraft();
        const reload = await fixture(f.savedPreferences.at(-1).auto_large_summary);
        assert.equal(reload.api.state().settings.threshold, 80000);
        assert.equal(reload.api.evaluate('summaryInputBudget(1000000)'), 92001);
    }
});

test('fresh installs default to MoM style, eight retained messages, a 100000-token trigger and batch budget, and a 10000-token compression target', async () => {
    const f = await fixture({ __fresh: true });
    const s = f.api.state().settings;
    assert.equal(s.promptStyle, 'chronicle');
    assert.equal(s.keepRecent, 8);
    assert.equal(s.threshold, 100000);
    assert.equal(s.summaryStrategy, 'single');
    assert.equal(s.batchInputTokens, 100000);
    assert.equal(s.compressTarget, 10000);
    assert.equal(s.prompt, defaultPrompt('chronicle', 'incremental'));
});

test('missing styles default to MoM and keep old custom text in the traditional template slot', async () => {
    const f = await fixture({ __fresh: true, prompt: '老用户自己的模板' });
    const s = f.api.state().settings;
    assert.equal(s.promptStyle, 'chronicle');
    assert.equal(s.prompt, defaultPrompt('chronicle', 'incremental'));
    assert.equal(s.prompts.incremental, '老用户自己的模板');
    const saved = await fixture({ promptStyle: 'traditional', prompts: { incremental: '已选风格的模板' } });
    assert.equal(saved.api.state().settings.prompt, '已选风格的模板');
});

test('settings normalization fills new templates and fields without touching saved custom prompts', async () => {
    const f = await fixture({ inputCap: 'huge', compressTarget: 'x', prompts: { incremental: '传统新增', merged: '传统合并' } });
    const s = f.api.state().settings;
    assert.equal(s.batchInputTokens, 100000);
    assert.equal(s.compressTarget, 10000);
    assert.equal(s.prompts.incremental, '传统新增');
    assert.equal(s.prompts.merged, '传统合并');
    for (const style of ['traditional', 'memory', 'chronicle']) {
        const key = { traditional: 'prompts', memory: 'memoryPrompts', chronicle: 'chroniclePrompts' }[style];
        assert.equal(s[key].compress, defaultPrompt(style, 'compress'));
    }
    for (const mode of ['incremental', 'merged']) assert.equal(s.chroniclePrompts[mode], defaultPrompt('chronicle', mode));
    assert.match(s.chroniclePrompts.merged, /人设、档案内的内容为了避免重复不记录/);
});

test('chronicle style runs its own template for normal summaries', async () => {
    const f = await fixture({ autoEnabled: false, promptStyle: 'chronicle', mode: 'merged' });
    f.prepareSummary();
    f.api.evaluate(`requestMainApiSummary = async (_context, prompt) => { __fixtures.usedPrompt = prompt; return '纪实结果'; };`);
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    assert.match(f.sandbox.__fixtures.usedPrompt, /开始执行\*\*全文大总结\*\*/);
    assert.match(f.sandbox.__fixtures.usedPrompt, /重要记忆锚点/);
    assert.equal(bookEntry(f).extensions.auto_large_summary.records.at(-1).promptStyle, 'chronicle');
});

test('compression reaching the target in one round saves once and leaves visibility alone', async () => {
    const f = await fixture({ autoEnabled: false });
    f.prepareSummary();
    await f.api.runLargeSummary({ manual: true });
    const flags = structuredClone(f.context.chat);
    const executed = f.executed.length;
    f.context.getTokenCountAsync = async text => String(text).length;
    let calls = 0;
    f.api.evaluate(`requestMainApiSummary = async (_context, prompt, options) => {
        __fixtures.calls = (__fixtures.calls ?? 0) + 1;
        if (!options.sourceOnly || !prompt.includes('目标：全文不超过 5000 token')) throw new Error('missing compress task');
        return '压缩后的短总结';
    };`);
    assert.equal(await f.api.runLargeSummary({ operation: 'compress' }), true);
    calls = f.sandbox.__fixtures.calls;
    assert.equal(calls, 1);
    const entry = bookEntry(f);
    assert.equal(entry.content, '压缩后的短总结');
    assert.equal(entry.extensions.auto_large_summary.records.at(-1).operation, 'compress');
    assert.equal(f.executed.length, executed, 'compression never hides messages');
    assert.deepEqual(f.context.chat, flags);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('compression re-compresses until under target and stops after three rounds', async () => {
    for (const [outputs, expectedCalls, expectedContent] of [
        [['x'.repeat(900), 'y'.repeat(300)], 2, 'y'.repeat(300)],
        [['x'.repeat(900), 'y'.repeat(800), 'z'.repeat(700)], 3, 'z'.repeat(700)],
    ]) {
        const f = await fixture({ autoEnabled: false, compressTarget: 500 });
        f.prepareSummary();
        await f.api.runLargeSummary({ manual: true });
        f.context.getTokenCountAsync = async text => String(text).length;
        f.sandbox.__fixtures.outputs = outputs;
        f.api.evaluate(`requestMainApiSummary = async (_context, prompt) => {
            const index = __fixtures.compressCalls = (__fixtures.compressCalls ?? 0) + 1;
            if (index > 1 && !prompt.includes('上一次压缩后仍有约')) throw new Error('missing retry note');
            return __fixtures.outputs[index - 1] ?? 'should not be asked';
        };`);
        assert.equal(await f.api.runLargeSummary({ operation: 'compress' }), true);
        assert.equal(f.sandbox.__fixtures.compressCalls, expectedCalls);
        assert.equal(bookEntry(f).content, expectedContent);
        const status = f.controls.get('.als-status').textContent;
        if (expectedCalls === 3) assert.match(status, /700 token，超过 500 token 的目标/);
        else assert.doesNotMatch(status, /超过/);
    }
});

test('compression resumes the final retry after a failure without exceeding three completed rounds', async () => {
    const f = await fixture({ autoEnabled: false, compressTarget: 500 });
    f.prepareSummary();
    await f.api.runLargeSummary({ manual: true });
    f.context.getTokenCountAsync = async text => text.length;
    f.api.evaluate(`requestMainApiSummary = async () => {
        const call = __fixtures.calls = (__fixtures.calls ?? 0) + 1;
        if (call === 3) throw new Error('network failure');
        return 'x'.repeat(1000 - 100 * call);
    };`);
    await f.api.runLargeSummary({ operation: 'compress' });
    assert.equal(f.api.evaluate('summaryJob("archive-a").compressRound'), 2);
    assert.equal(await f.api.evaluate('resumeSummaryJob()'), true);
    assert.equal(f.sandbox.__fixtures.calls, 4);
    assert.equal(bookEntry(f).content.length, 600);
    assert.match(f.controls.get('.als-status').textContent, /600 token，超过 500 token 的目标/);
});

test('completed compression retries a failed save offline without rerunning the model or tokenizer', async () => {
    const f = await fixture({ autoEnabled: false, compressTarget: 500 });
    f.prepareSummary();
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    f.sandbox.__fixtures.previous = structuredClone(bookEntry(f));
    const save = f.context.saveWorldInfo;
    f.context.saveWorldInfo = async () => { throw new Error('write failed'); };
    f.api.evaluate(`requestMainApiSummary = async () => '压缩后正文';`);
    await f.api.runLargeSummary({ operation: 'compress', compressRounds: 1 });
    const job = f.api.evaluate('summaryJob("archive-a")');
    assert.equal(job.compressRounds, 1);
    assert.ok(job.compression);
    f.context.saveWorldInfo = save;
    f.api.evaluate(`reconcileArchiveMetadata(getContext().chatMetadata.auto_large_summary, __fixtures.previous);
        settings.apiMode = 'external';
        countSummaryTokens = async () => { throw new Error('unexpected token count'); };
        requestMainApiSummary = async () => { throw new Error('unexpected request'); };`);
    assert.equal(await f.api.evaluate('resumeSummaryJob()'), true);
    assert.equal(bookEntry(f).content, '压缩后正文');
});

test('oversized memory stays untouched until the user opts into bounded compression segments', async () => {
    const f = await fixture({ autoEnabled: false, compressTarget: 500 });
    f.prepareSummary();
    f.api.evaluate(`requestMainApiSummary = async () => '旧总结'.repeat(3500);`);
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    f.context.getTokenCountAsync = async text => text.length;
    const executed = f.executed.length;
    const writes = f.writes.length;
    f.api.evaluate(`settings.batchInputTokens = 4000; __fixtures.calls = 0;
        requestMainApiSummary = async () => { __fixtures.calls++; return '不应覆盖'; };`);
    for (const operation of ['compact', 'compress']) {
        assert.notEqual(await f.api.runLargeSummary({ operation }), true);
        assert.match(f.controls.get('.als-status').textContent, /一次总结.*未发送.*自动分段/);
        assert.equal(f.api.evaluate('summaryJob("archive-a")'), null);
        assert.equal(f.sandbox.__fixtures.calls, 0);
        assert.equal(f.writes.length, writes);
        assert.equal(f.executed.length, executed);
    }
    f.api.evaluate(`settings.summaryStrategy = 'segmented'; requestMainApiSummary = async (_, prompt, options) => {
        if (!options.sourceOnly || !prompt.includes('目标：全文不超过 500 token') || prompt.length > 4000) throw new Error('invalid compression request');
        __fixtures.calls++;
        return prompt.includes('整合各段压缩结果') ? '合并后的压缩结果' : '该段的压缩结果';
    };`);
    assert.equal(await f.api.runLargeSummary({ operation: 'compress' }), true);
    assert.ok(f.sandbox.__fixtures.calls > 2);
    assert.equal(bookEntry(f).content, '合并后的压缩结果');
    assert.equal(f.executed.length, executed);
});

test('compression of an empty archive does not call the model', async () => {
    const f = await fixture();
    f.prepareSummary();
    f.api.evaluate('requestMainApiSummary = async () => { throw new Error("must not call"); };');
    assert.equal(await f.api.runLargeSummary({ operation: 'compress' }), false);
    assert.equal(f.writes.length, 0);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('integration template override runs once without saving and new options are validated', async () => {
    const f = await fixture({ autoEnabled: false, prompts: { incremental: 'incremental-template', merged: 'merged-template' } });
    f.prepareSummary();
    f.api.evaluate(`integrationReady = true;
        requestMainApiSummary = async (context, prompt) => { __fixtures.usedPrompt = prompt; return 'summary result'; };`);
    const api = f.sandbox.window.MeowLargeSummary;
    const before = structuredClone(f.api.state().settings);
    assert.ok(api.getState().capabilities.includes('runManual.template'));
    assert.ok(api.getState().capabilities.includes('compress'));
    assert.equal(await api.runManual({ mode: 'merged', template: '蓝图的单次模板' }), true);
    assert.equal(f.sandbox.__fixtures.usedPrompt, '蓝图的单次模板');
    // The marker index is bookkeeping for the saved entry, not a user setting.
    assert.deepEqual({ ...structuredClone(f.api.state().settings), entryIndex: undefined }, { ...before, entryIndex: undefined });
    await assert.rejects(api.runManual({ operation: 'compact', template: 'x' }), /template/);
    await assert.rejects(api.runManual({ template: '  ' }), /template/);
    await assert.rejects(api.runManual({ operation: 'summary', target: 3000 }), /target/);
    await assert.rejects(api.runManual({ operation: 'compress', target: 100 }), /target/);
});

// 1.8.0: deleting or unmounting the summary book while a chat still relies on it.
async function summarizedChat() {
    const f = await fixture();
    f.prepareSummary();
    assert.equal(await f.api.runLargeSummary(), true);
    f.api.evaluate('updateWorldBookStatus = async () => {}; renderDirectory = async () => {};');
    const name = f.api.state().settings.worldBookName;
    const all = f.sandbox.document.querySelectorAll;
    f.options = [];
    f.sandbox.document.querySelectorAll = selector => selector === '#world_info option' ? f.options : all(selector);
    f.send = (type = 'normal') => { let aborted = false; f.interceptor([], 1000, () => { aborted = true; }, type); return aborted; };
    f.deleteBook = async () => { await f.context.saveWorldInfo(name, { entries: {} }); f.options = []; };
    return { f, name, archive: f.context.chatMetadata.auto_large_summary };
}

test('a deleted book blocks normal sends, resets the stale cursor and restores from the chat backup without a model call', async () => {
    const { f, name, archive } = await summarizedChat();
    const saved = bookEntry(f);
    assert.equal(archive.memoryBackup.content, saved.content, 'each saved summary is copied into the chat file');
    await f.deleteBook();
    assert.equal(f.send(), true, 'sending without the memory would silently forget the hidden floors');
    assert.ok(archive.memoryLost);
    assert.equal(archive.lastSummarizedThrough, -1, 'a later summary can no longer skip the lost floors');
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), false);
    assert.equal(f.api.evaluate('canSummarize(getContext(), false)'), false);
    assert.equal(f.send('quiet'), false, 'quiet requests from other extensions are not blocked');
    assert.ok(f.notices.some(notice => notice.kind === 'warning' && /世界书被删除/.test(notice.args[0])));
    f.api.evaluate(`activateWorldBook = async () => {};
        requestMainApiSummary = async () => { throw new Error('restoring a backup must not call the model'); };`);
    const executed = f.executed.length;
    assert.equal(await f.api.evaluate('restoreMemoryBackup()'), true);
    const restored = bookEntry(f);
    assert.equal(restored.content, saved.content);
    assert.equal(restored.disable, true);
    assert.equal(archive.memoryLost, undefined);
    assert.equal(archive.lastSummarizedThrough, 9);
    assert.equal(archive.round, 1);
    assert.equal(f.executed.length, executed, 'visibility is untouched: the restored memory covers the hidden floors');
    assert.ok(f.context.chat.slice(0, 10).every(message => message.is_system));
    f.options = [{ textContent: name, selected: true }];
    assert.equal(f.send(), false);
    assert.deepEqual(litUids(f), [restored.uid]);
    assert.equal(f.api.state().sendLockDepth, 0);
});

test('a book removed from the global list is re-enabled at send time without blocking or a network call', async () => {
    const { f, name, archive } = await summarizedChat();
    let dispatched = 0;
    f.sandbox.Event = class { constructor(type, init) { Object.assign(this, { type, ...init }); } };
    const option = { textContent: name, selected: false, parentElement: { dispatchEvent(event) { if (event.type === 'change') dispatched++; } } };
    f.options = [option];
    let requests = 0;
    const fetch = f.sandbox.fetch;
    f.sandbox.fetch = async (...args) => { requests++; return await fetch(...args); };
    f.context.updateWorldInfoList = async () => { requests++; };
    assert.equal(f.send(), false);
    assert.equal(option.selected, true);
    assert.equal(dispatched, 1);
    assert.equal(requests, 0);
    assert.equal(archive.memoryLost, undefined);
    assert.equal(f.send(), false);
    assert.equal(dispatched, 1, 'an already mounted book is left alone');
});

test('reopening a chat whose book was deleted marks the loss once; continuing keeps hidden originals restorable', async () => {
    const { f, archive } = await summarizedChat();
    await f.deleteBook();
    await f.api.evaluate('syncCurrentArchive()');
    assert.ok(archive.memoryLost);
    assert.equal(archive.round, 0);
    assert.ok(archive.memoryBackup, 'the backup survives the loss');
    assert.equal(archive.summaryHidden.changes.length, 10);
    assert.equal(f.send(), true);
    f.sandbox.window.confirm = () => false;
    await f.api.evaluate('acceptMemoryLoss()');
    assert.ok(archive.memoryLost, 'cancelling the confirmation changes nothing');
    f.sandbox.window.confirm = () => true;
    await f.api.evaluate('acceptMemoryLoss()');
    assert.equal(archive.memoryLost, undefined);
    assert.equal(f.send(), false);
    assert.equal(f.api.evaluate('canSummarize(getContext(), true)'), true);
    assert.ok(f.context.chat.slice(0, 10).every(message => message.is_system), 'originals stay hidden until the user restores them');
});

test('restoring hidden originals is also a valid answer to a lost book', async () => {
    const { f, archive } = await summarizedChat();
    await f.deleteBook();
    await f.api.evaluate('syncCurrentArchive()');
    f.sandbox.window.confirm = () => true;
    assert.equal(await f.api.evaluate('restoreOrphanedMessages()'), true);
    assert.equal(archive.memoryLost, undefined);
    assert.ok(f.context.chat.every(message => !message.is_system));
    assert.equal(f.send(), false);
});

test('a re-imported book clears the loss; an unsettled or pending-branch chat waits instead of sending without memory', async () => {
    const { f, archive } = await summarizedChat();
    const book = structuredClone(f.sandbox.__fixtures.book());
    await f.deleteBook();
    await f.api.evaluate('syncCurrentArchive()');
    assert.ok(archive.memoryLost);
    await f.context.saveWorldInfo(f.api.state().settings.worldBookName, book);
    await f.api.evaluate('syncCurrentArchive()');
    assert.equal(archive.memoryLost, undefined);
    assert.equal(archive.lastSummarizedThrough, 9);
    archive.branch = { pending: true };
    assert.equal(f.send(), true);
    delete archive.branch;
    f.setContext({ ...f.context, chatId: 'branch-chat', chatMetadata: { ...f.context.chatMetadata, integrity: 'new-integrity',
        auto_large_summary: { ...archive, chatIntegrity: 'old-integrity' } } });
    f.api.evaluate('pendingChatSync = 1');
    assert.equal(f.send(), true, 'a branch copy must not inject the parent memory before it gets its own archive');
    assert.deepEqual(litUids(f), []);
    f.setContext({ ...f.context, chatId: 'new-chat', chatMetadata: {} });
    assert.equal(f.send(), false, 'a brand-new chat has no memory to wait for');
    f.api.evaluate('pendingChatSync = 0');
});

test('a branch of a never-summarized chat settles without a book and does not block sending', async () => {
    const f = await fixture();
    f.api.evaluate('updateWorldBookStatus = async () => {}; renderDirectory = async () => {};');
    await f.api.evaluate('syncCurrentArchive()');
    assert.ok(f.context.chatMetadata.auto_large_summary?.archiveId);
    assert.deepEqual(f.context.getWorldInfoNames(), []);
    const branch = { ...f.context, chatId: 'branch-unsummarized', chatMetadata: structuredClone(f.context.chatMetadata) };
    f.setContext(branch);
    await f.api.evaluate('syncCurrentArchive()');
    const archive = branch.chatMetadata.auto_large_summary;
    assert.ok(archive.branch, 'switching to a copied chat is treated as a branch');
    assert.equal(archive.branch?.pending, false, 'no book means no parent memory to wait for');
    assert.equal(archive.round, 0);
    assert.equal(f.writes.length, 0, 'settling a branch never creates the book');
    let aborted = false;
    f.interceptor([], 1000, () => { aborted = true; }, 'normal');
    assert.equal(aborted, false, 'the branch must not wait forever for a summary that cannot exist');
});

// 1.8.3: other world-book editors (酒馆助手-based managers) rebuild every entry
// from a fixed field list and drop `extensions`, so the whole book lost its marker.
function stripMarkers(book) {
    const copy = structuredClone(book);
    for (const entry of Object.values(copy.entries)) delete entry.extensions;
    return copy;
}

async function strippedChat({ withIndex = true, oldCursorReset = false } = {}) {
    const ctx = await summarizedChat();
    const { f, name, archive } = ctx;
    ctx.saved = bookEntry(f);
    if (!withIndex) delete f.api.state().settings.entryIndex;
    const edited = stripMarkers(f.sandbox.__fixtures.book());
    Object.values(edited.entries)[0].content += '\n手改了一句';
    await f.context.saveWorldInfo(name, edited);
    if (oldCursorReset) Object.assign(archive, { round: 0, lastSummarizedThrough: -1, sourceEnd: null, sourceDigest: undefined });
    f.writes.length = 0;
    return ctx;
}

test('a book whose markers another editor stripped is recognised again from the marker index', async () => {
    const { f, name, archive, saved } = await strippedChat();
    assert.ok(f.api.state().settings.entryIndex[name][saved.uid], 'every saved summary is indexed in the extension settings');
    assert.equal(f.api.state().settings.entryIndex[name][saved.uid].meta.records, undefined, 'the index stays light');
    const read = await f.api.evaluate(`readWorldBookData(getContext(), settings.worldBookName)`);
    assert.equal(f.api.evaluate('summaryRows')(read).length, 1, 'the records page lists it again');
    await f.api.evaluate('syncCurrentArchive()');
    assert.equal(archive.round, 1);
    assert.equal(archive.lastSummarizedThrough, 9, 'the cursor is kept, so hidden floors are not forgotten');
    assert.equal(f.writes.length, 1, 'the restored marker is written back once');
    const repaired = bookEntry(f);
    assert.equal(repaired.extensions.auto_large_summary.archiveId, archive.archiveId);
    assert.match(repaired.content, /手改了一句/, 'the hand edit is kept');
    assert.equal(repaired.disable, true);
    f.options = [{ textContent: name, selected: true }];
    assert.equal(f.send(), false);
    assert.deepEqual(litUids(f), [repaired.uid]);
    await f.api.evaluate('syncCurrentArchive()');
    assert.equal(f.writes.length, 1, 'a whole book is not written again');
});

test('ST still holding the stripped copy injects the current memory once the chat has read it', async () => {
    const { f, archive } = await strippedChat();
    const stripped = f.sandbox.__fixtures.book().entries;
    f.context.saveWorldInfo = async () => { throw new Error('offline'); };
    await f.api.evaluate('syncCurrentArchive()');
    assert.equal(archive.round, 1, 'a failed write-back still keeps the cursor');
    assert.deepEqual(litUids(f, stripped), [Number(Object.keys(stripped)[0])]);
});

test('a chat adopts its unmarked entry without an index, even after an older version reset the cursor', async () => {
    const { f, archive, saved } = await strippedChat({ withIndex: false, oldCursorReset: true });
    const before = await f.api.evaluate(`readWorldBookData(getContext(), settings.worldBookName)`);
    assert.equal(f.api.evaluate('summaryRows')(before).length, 0);
    const orphans = f.api.evaluate('summaryRows')(f.api.evaluate('markOrphanEntries')(before));
    assert.equal(orphans.length, 1, 'the records page still shows the unmarked summary');
    assert.equal(orphans[0].meta.orphan, true);
    assert.equal(orphans[0].meta.cardKey, 'a.png');
    assert.equal(orphans[0].meta.chatName, 'chat-a');
    await f.api.evaluate('syncCurrentArchive()');
    const adopted = bookEntry(f);
    const meta = adopted.extensions.auto_large_summary;
    assert.equal(meta.archiveId, archive.archiveId);
    assert.equal(meta.orphan, undefined);
    assert.equal(meta.coveredTo, saved.extensions.auto_large_summary.coveredTo, 'coverage comes from the chat backup');
    assert.equal(archive.lastSummarizedThrough, 9);
    assert.equal(archive.round, 1);
    assert.ok(f.api.state().settings.entryIndex[f.api.state().settings.worldBookName][adopted.uid]);
});

test('saving a stripped book while the chat is open does not count as deleting the memory', async () => {
    const { f, name, archive } = await strippedChat({ withIndex: false });
    await f.api.evaluate(`onWorldBookUpdated(${JSON.stringify(name)})`);
    assert.equal(archive.round, 1);
    assert.equal(archive.lastSummarizedThrough, 9);
    assert.ok(f.api.evaluate('currentSummaryEntry'), 'the edited text is still the current memory');
    assert.match(f.api.evaluate('currentSummaryEntry.content'), /手改了一句/);
});

test('unmarked entries that belong to nobody are never claimed by another chat', async () => {
    const { f, name, archive } = await strippedChat({ withIndex: false });
    const book = f.sandbox.__fixtures.book();
    Object.values(book.entries)[0].comment = '喵喵大总结 · 角色 A · 另一个聊天';
    Object.values(book.entries)[0].content = '别的聊天的总结';
    await f.context.saveWorldInfo(name, book);
    f.writes.length = 0;
    await f.api.evaluate('syncCurrentArchive()');
    assert.equal(f.writes.length, 0);
    assert.equal(archive.round, 0);
});

test('the chat backup follows world-book edits and is created for older summaries on first open', async () => {
    const { f, archive } = await summarizedChat();
    const edited = structuredClone(f.sandbox.__fixtures.book());
    const entry = Object.values(edited.entries)[0];
    entry.content = '手改后的总结';
    await f.context.saveWorldInfo(f.api.state().settings.worldBookName, edited);
    await f.api.evaluate(`onWorldBookUpdated(settings.worldBookName)`);
    assert.equal(archive.memoryBackup.content, '手改后的总结');
    delete archive.memoryBackup;
    let saves = 0;
    f.context.saveMetadata = async () => { saves++; };
    await f.api.evaluate('syncCurrentArchive()');
    assert.equal(archive.memoryBackup.content, '手改后的总结');
    assert.equal(saves, 1);
    await f.api.evaluate('syncCurrentArchive()');
    assert.equal(saves, 1, 'an unchanged backup is not saved again');
});

// 1.8.2 (reported by a user): "回到默认设置" also reset the book name, every chat
// opened afterwards silently lost its memory with the old floors still hidden,
// and the cursor was wiped. Renaming back has to reconnect on its own.
async function twoBookFixture() {
    const f = await fixture({ worldBookName: '大总结世界书' });
    const books = new Map([['大总结世界书', { entries: { 0: { ...ownedSummaryEntry(0, 'archive-a'), constant: false, disable: true } } }]]);
    f.context.getWorldInfoNames = () => [...books.keys()];
    f.context.saveWorldInfo = async (name, data) => { f.writes.push({ name, data: structuredClone(data) }); books.set(name, structuredClone(data)); };
    f.sandbox.fetch = async (url, init) => {
        const name = JSON.parse(init.body).name;
        return books.has(name) ? new Response(JSON.stringify(books.get(name))) : new Response('not found', { status: 404 });
    };
    for (let i = 0; i <= 5; i++) f.context.chat[i].is_system = true;
    f.context.chatMetadata.auto_large_summary = { archiveId: 'archive-a', cardKey: 'a.png', chatId: 'chat-a', chatName: 'chat-a',
        characterName: '角色 A', worldBookName: '大总结世界书', lastSummarizedThrough: 5, round: 1, autoTriggerArmed: true };
    f.api.evaluate('activateWorldBook = async () => {}; updateWorldBookStatus = async () => {};');
    const lit = name => {
        const lore = { globalLore: Object.values(books.get(name)?.entries ?? {}).map(e => ({ ...e, world: name })), characterLore: [], chatLore: [], personaLore: [] };
        f.api.evaluate('lightCurrentMemory')(lore);
        return lore.globalLore.filter(e => !e.disable && e.constant).map(e => e.uid);
    };
    const rename = async name => {
        f.api.evaluate(`settingsDraft.worldBookName = ${JSON.stringify(name)}`);
        await f.api.saveSettingsDraft();
        await f.api.evaluate('chatSyncChain');
    };
    await f.api.evaluate('scheduleChatSync()');
    return { f, books, lit, rename, archive: () => f.context.chatMetadata.auto_large_summary };
}

test('resetting settings keeps the summary book name', async () => {
    const reset = source.slice(source.indexOf("'.als-settings-reset').addEventListener"));
    assert.match(reset.slice(0, reset.indexOf('});')), /settingsDraft\.worldBookName = settings\.worldBookName;/);
});

test('a book name without this chat holds sends instead of silently forgetting, and renaming back reconnects', async () => {
    const { f, lit, rename, archive } = await twoBookFixture();
    assert.deepEqual(lit('大总结世界书'), [0]);
    await rename('喵喵大总结世界书');
    assert.equal(archive().memoryLost?.book, '大总结世界书');
    assert.match(f.api.evaluate('memoryBlockReason()'), /从“大总结世界书”改成了“喵喵大总结世界书”/);
    assert.equal(f.context.chat.filter(m => m.is_system).length, 6, 'summarized floors stay hidden until the user chooses');
    assert.equal(f.api.evaluate('canSummarize()'), false);
    await rename('大总结世界书');
    assert.equal(archive().memoryLost, undefined);
    assert.equal(archive().bookMovedFrom, undefined);
    assert.equal(archive().lastSummarizedThrough, 5);
    assert.equal(archive().round, 1);
    assert.equal(archive().worldBookName, '大总结世界书');
    assert.equal(f.api.evaluate('memoryBlockReason()'), '');
    assert.deepEqual(lit('大总结世界书'), [0]);
});

test('moving to a book that already holds this chat takes it over without a lost state', async () => {
    const { f, books, lit, rename, archive } = await twoBookFixture();
    books.set('新书', structuredClone(books.get('大总结世界书')));
    await rename('新书');
    assert.equal(archive().memoryLost, undefined);
    assert.equal(archive().lastSummarizedThrough, 5);
    assert.equal(f.api.evaluate('memoryBlockReason()'), '');
    assert.deepEqual(lit('新书'), [0]);
});

// Input/output budgets belong to the actual summary route.
test('budget preview distinguishes assembly and batch limits, including after saving settings', async () => {
    const f = await fixture({ batchInputTokens: 50000 });
    f.controls.set('.als-effective-budget', {});
    const preview = () => f.controls.get('.als-effective-budget').textContent;
    f.api.evaluate('currentInputBudget = 20000; syncBudgetPreview()');
    assert.match(preview(), /20,000/);
    assert.doesNotMatch(preview(), /70%/);
    f.api.evaluate('settingsDraft.summaryStrategy = "segmented"; syncBudgetPreview()');
    assert.match(preview(), /14,000.*主连接可用输入的 70%/);
    f.api.evaluate('settingsDraft.batchBudgetMode = "manual"; syncBudgetPreview()');
    assert.match(preview(), /20,000.*主连接可用输入/);
    assert.doesNotMatch(preview(), /70%/);
    f.api.evaluate(`settingsDraft.apiMode = "secondary"; settingsDraft.secondaryModel = "example";
        settingsDraft.secondaryUrl = "https://secondary.test/v1";
        settingsDraft.secondaryMaxTokens = 8192; settingsDraft.compressRounds = 1;
        scheduleChatSync = async () => {}; syncBudgetPreview()`);
    assert.match(preview(), /50,000.*副 API.*20,000/);
    await f.api.saveSettingsDraft();
    const g = await fixture(f.savedPreferences.at(-1).auto_large_summary);
    assert.equal(g.api.state().settings.summaryStrategy, 'segmented');
    assert.equal(g.api.state().settings.batchBudgetMode, 'manual');
    assert.equal(g.api.state().settings.compressRounds, 1);
    assert.equal(g.api.buildSecondaryRequest(g.context, { prompt: '输入' }, g.api.getSecondaryConfig()).max_tokens, 8192);
    g.api.evaluate('activeRun = { job: { version: 1 } }');
    assert.equal(g.api.buildSecondaryRequest(g.context, { prompt: '旧任务' }, g.api.getSecondaryConfig()).max_tokens, 65536);
});

test('an invalid output budget is reported on save only for the selected secondary API', async () => {
    const f = await fixture({ apiMode: 'secondary', secondaryModel: 'demo', secondaryUrl: 'https://secondary.test/v1' });
    let reports = 0;
    f.controls.set('.als-secondary-max-tokens', {
        validity: { valid: false }, closest: () => null, reportValidity: () => reports++,
    });
    f.api.evaluate('settingsDraft.batchInputTokens = 15000; scheduleChatSync = async () => {}');
    await f.api.saveSettingsDraft();
    assert.equal(reports, 1);
    assert.notEqual(f.api.state().settings.batchInputTokens, 15000);
    f.api.evaluate('settingsDraft.apiMode = "main"');
    await f.api.saveSettingsDraft();
    assert.equal(reports, 1);
    assert.equal(f.api.state().settings.batchInputTokens, 15000);
});

test('invalid budget preferences revert to safe defaults without changing other saved limits', async () => {
    const f = await fixture({ summaryStrategy: 'weird', batchBudgetMode: 'weird', secondaryMaxTokens: -5, compressRounds: 35, batchInputTokens: 43123 });
    const s = f.api.state().settings;
    assert.equal(s.summaryStrategy, 'single');
    assert.equal(s.batchBudgetMode, 'auto');
    assert.equal(s.secondaryMaxTokens, 65536);
    assert.equal(s.compressRounds, 3);
    assert.equal(s.batchInputTokens, 43123);
});

test('external input declarations are planning-only and never override the route output limit', async () => {
    const f = await fixture({ apiMode: 'external', summaryStrategy: 'segmented', batchInputTokens: 50000, secondaryMaxTokens: 8096 });
    f.controls.set('.als-effective-budget', {});
    f.sandbox.window.MeowLargeSummary.setExternalRoute({ id: 'demo', label: '测试线路', resolve: async () => ({
        chat_completion_source: 'custom', model: 'demo', max_input_tokens: 30000, max_tokens: 2168,
    }) });
    const route = await f.api.evaluate('resolveExternalRoute()');
    assert.equal(route.maxInputTokens, 30000);
    const payload = f.api.evaluate('buildExternalRequest')(f.context, { prompt: '摘要' }, route.fields);
    assert.equal(payload.max_tokens, 2168);
    assert.ok(!Object.hasOwn(payload, 'max_input_tokens'));
    assert.match(f.controls.get('.als-effective-budget').textContent, /30,000.*外部线路/);
    f.sandbox.window.MeowLargeSummary.setExternalRoute({ id: 'bad', label: '错误声明', resolve: async () => ({
        chat_completion_source: 'custom', model: 'demo', max_input_tokens: -1,
    }) });
    await assert.rejects(f.api.evaluate('resolveExternalRoute()'), /外部线路/);
});

for (const apiMode of ['main', 'secondary', 'external']) {
    test(`a small host assembly budget only limits full assembly and main-model requests (${apiMode})`, async () => {
        const f = await fixture({ apiMode, summaryStrategy: 'segmented', autoEnabled: false, batchInputTokens: 24000, secondaryModel: 'demo',
            secondaryUrl: 'https://example.test/v1', prompts: { incremental: '只记要点' } });
        if (apiMode === 'external') f.sandbox.window.MeowLargeSummary.setExternalRoute({
            id: 'demo', label: '测试线路', resolve: async () => ({ chat_completion_source: 'custom', model: 'demo', max_input_tokens: 5000 }),
        });
        f.prepareSummary();
        f.context.mainApi = 'openai';
        f.context.chatCompletionSettings = { openai_max_context: 6000, openai_max_tokens: 2000 };
        f.context.getTokenCountAsync = async text => text.length;
        f.context.chat.forEach(message => { message.mes += '记'.repeat(300); });
        f.api.evaluate(`__fixtures.sent = []; requestMainApiSummary = async (_, prompt, options) => {
            __fixtures.sent.push({ length: prompt.length, sourceOnly: options.sourceOnly });
            return '已整理';
        }`);
        assert.equal(await f.api.runLargeSummary({ manual: true }), true);
        const sent = f.sandbox.__fixtures.sent;
        assert.ok(sent.every(part => part.sourceOnly));
        const limit = { main: 2800, secondary: 24000, external: 5000 }[apiMode];
        assert.ok(sent.every(part => part.length <= limit));
        if (apiMode === 'secondary') assert.equal(sent.length, 1);
        else assert.ok(sent.length > 1);
        if (apiMode !== 'main') assert.ok(sent.some(part => part.length > 2800), 'target budget is used');
    });
}

for (const scenario of ['main', 'secondary', 'external', 'text', 'missing floor', 'tokenizer error', 'Gemini batches'])
for (const summaryStrategy of scenario === 'Gemini batches' ? ['segmented'] : ['single', 'segmented']) {
    test(`final request budget checks the assembled payload before fetch (${scenario}, ${summaryStrategy})`, async () => {
        const shielded = scenario === 'Gemini batches';
        const apiMode = shielded || scenario === 'external' ? 'external' : scenario === 'secondary' ? 'secondary' : 'main';
        const f = await fixture({ apiMode, summaryStrategy, autoEnabled: false, streamSummary: false, batchInputTokens: 4000,
            secondaryUrl: 'https://secondary.test/v1', secondaryKey: 'fixture-key', secondaryModel: 'demo',
            prompts: { incremental: '只记要点' } });
        f.sandbox.TextEncoder = TextEncoder;
        if (apiMode === 'external') f.sandbox.window.MeowLargeSummary.setExternalRoute({
            id: 'demo', label: '测试线路', resolve: async () => ({
                chat_completion_source: 'custom', model: shielded ? 'gemini-4-demo' : 'demo', max_input_tokens: 2500,
                custom_url: 'https://external.test/v1', custom_include_headers: 'Authorization: Bearer fixture-key',
            }),
        });
        f.prepareSummary({ nativeRequest: true, coverage: true });
        f.context.mainApi = scenario === 'text' ? 'kobold' : 'openai';
        const hostInput = summaryStrategy === 'single' && apiMode === 'main' ? 4500 : 18000;
        f.context.chatCompletionSettings = { openai_max_context: hostInput + 2000, openai_max_tokens: 2000 };
        if (shielded) f.context.chat.forEach(message => { message.mes += '记'.repeat(300); });
        const counted = [], sent = [], fetch = f.sandbox.fetch;
        let assemblies = 0;
        f.context.getTokenCountAsync = async text => {
            counted.push(text);
            assert.ok(!text.includes('长预设'), 'the configured text tokenizer never sees assembled presets');
            return text.length;
        };
        f.context.countForTest = async messages => {
            const text = messages.map(message => message.content).join('\n');
            counted.push(text);
            if (scenario === 'tokenizer error' && text.includes('长预设')) throw new Error('计数失败');
            return text.length;
        };
        f.sandbox.fetch = async (url, init) => {
            if (!url.includes('/generate')) return fetch(url, init);
            sent.push(JSON.parse(init.body));
            return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '完整总结' } }] }));
        };
        f.context.generate = async () => {
            assemblies++;
            f.api.onGenerationAfterCommands('quiet', {}, false);
            const core = f.context.chat.map((message, index) => ({ ...message, index }));
            f.interceptor(core, hostInput, () => assert.fail('unexpected abort'), 'quiet');
            const messages = [{ role: 'system', content: '长预设'.repeat(1800) },
                ...core.slice(scenario === 'missing floor' ? 1 : 0).map(message => ({
                    role: message.is_user ? 'user' : 'assistant', content: message.mes,
                }))];
            const text = scenario === 'text';
            const payload = text ? { prompt: messages.map(message => message.content).join('\n') }
                : { type: 'quiet', model: 'mock', messages };
            if (text) {
                await f.context.eventSource.emit('after-data', payload, false);
                f.api.onFinalPromptData(payload, false);
            } else {
                await f.context.eventSource.emit('prompt-ready', { chat: messages, dryRun: false });
                f.api.onMainApiRequest(payload);
            }
            const url = text ? '/api/backends/kobold/generate' : '/api/backends/chat-completions/generate';
            const response = await f.sandbox.fetch(url, { body: JSON.stringify(payload) });
            return (await response.json()).choices[0].message.content;
        };
        const completed = await f.api.runLargeSummary({ manual: true });
        assert.ok(counted.every(text => !/fixture-key|secondary\.test|external\.test/.test(text)));
        if (scenario === 'missing floor' || scenario === 'tokenizer error') {
            assert.notEqual(completed, true);
            assert.equal(sent.length, 0);
            assert.equal(assemblies, 1, 'coverage and tokenizer errors never trigger a fallback');
            assert.deepEqual(f.executed, []);
            if (scenario === 'missing floor') {
                assert.ok(counted.every(text => !text.includes('长预设')));
                if (summaryStrategy === 'single') assert.match(f.controls.get('.als-status').textContent, /自动分段/);
            } else assert.match(f.controls.get('.als-status').textContent, /计数失败/);
            return;
        }
        if (summaryStrategy === 'single') {
            assert.notEqual(completed, true);
            assert.equal(assemblies, 1, 'never switch to a source-only prompt on overflow');
            assert.equal(sent.length, 0);
            assertSingleOverflow(f, scenario === 'main' ? hostInput : apiMode === 'external' ? 2500 : 4000);
            return;
        }
        assert.equal(completed, true, f.controls.get('.als-status').textContent);
        if (shielded) assert.ok(sent.length > 1 && sent.every(payload => payload.tools?.length));
        else {
            assert.equal(assemblies, 2, 'one rejected assembly and one independent source batch');
            assert.equal(sent.length, 1, 'only one model call');
        }
        for (const payload of sent) {
            const text = payload.prompt ?? payload.messages.map(message => message.content ?? '').join('\n\n');
            assert.doesNotMatch(text, /长预设/);
            assert.ok(text.length <= (apiMode === 'external' ? 2500 : 4000));
        }
        assert.match(bookEntry(f).content, /完整总结/);
    });
}

test('new external input budget invalidates unfinished generation but can be restored without changing providers', async () => {
    const f = await fixture({ apiMode: 'external', autoEnabled: false });
    f.prepareSummary();
    let maxInputTokens = 20000;
    f.sandbox.window.MeowLargeSummary.setExternalRoute({
        id: 'demo', label: '测试线路', resolve: async () => ({
            chat_completion_source: 'custom', model: 'demo', max_input_tokens: maxInputTokens,
        }),
    });
    f.api.evaluate(`__fixtures.calls = 0; requestMainApiSummary = async () => {
        if (++__fixtures.calls === 1) throw new Error('offline');
        return '恢复成功';
    }`);
    await f.api.runLargeSummary({ manual: true });
    assert.equal(f.sandbox.__fixtures.calls, 1);
    maxInputTokens = 13000;
    assert.notEqual(await f.api.evaluate('resumeSummaryJob()'), true);
    assert.match(f.controls.get('.als-status').textContent, /输入预算/);
    assert.equal(f.sandbox.__fixtures.calls, 1);
    maxInputTokens = 20000;
    assert.equal(await f.api.evaluate('resumeSummaryJob()'), true);
    assert.equal(f.sandbox.__fixtures.calls, 2);
});

for (const [rounds, lengths, expected] of [[1, [900], 900], [5, [900, 800, 810], 800], [6, [900, 850, 800, 490], 490]]) {
    test(`compression allows ${rounds} rounds and keeps the shortest result when progress stops`, async () => {
        const f = await fixture({ autoEnabled: false, compressTarget: 500 });
        f.prepareSummary();
        await f.api.runLargeSummary({ manual: true });
        f.context.getTokenCountAsync = async text => text.length;
        f.sandbox.__fixtures.lengths = [...lengths];
        f.api.evaluate(`requestMainApiSummary = async () => {
            const length = __fixtures.lengths.shift();
            if (!length) throw new Error('unexpected extra compression attempt');
            return 'x'.repeat(length);
        }`);
        assert.equal(await f.api.runLargeSummary({ operation: 'compress', compressRounds: rounds }), true);
        assert.equal(f.sandbox.__fixtures.lengths.length, 0);
        assert.equal(bookEntry(f).content.length, expected);
        assert.equal(f.api.state().settings.compressRounds, 3);
        if (rounds === 5) assert.match(f.controls.get('.als-status').textContent, /提前停止/);
    });
}

test('no-hide manual summary tracks 100 visible messages, skips repeats and undoes a later update without changing visibility', async () => {
    const f = await fixture({ autoEnabled: false, keepRecent: 12 });
    f.prepareSummary();
    f.context.chat = Array.from({ length: 100 }, (_, i) => ({ ...f.context.chat[i % 2], mes: '楼层 ' + i }));
    const original = structuredClone(f.context.chat);
    const c = overviewControls(f);
    f.controls.set('.als-once-visibility', { value: 'keep' });
    f.controls.set('.als-next-action', { dataset: {} });
    f.controls.set('.als-undo-restore', {});
    f.api.evaluate(`integrationReady = true;
        __fixtures.calls = 0;
        requestMainApiSummary = async () => '第' + (++__fixtures.calls) + '次记忆';
        syncActionState();`);
    assert.equal(c('.als-hide-count').textContent, '0 条');
    assert.equal(c('.als-keep-count').textContent, '100 条');
    assert.equal(await f.api.runLargeSummary({ manual: true, hideAfter: false }), true);
    const first = bookEntry(f);
    const meta = first.extensions.auto_large_summary;
    assert.equal(meta.sourceEnd, 99);
    assert.equal(meta.coveredTo, -1);
    assert.equal(meta.lastOperation.phase, 'complete');
    assert.equal(meta.lastOperation.result.keptVisible, 100);
    assert.equal(meta.lastOperation.result.newHidden, 0);
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceEnd, 99);
    assert.deepEqual(f.context.chat, original);
    assert.equal(c('.als-next-action').dataset.action, 'view-current');
    assert.equal(c('.als-undo-restore').hidden, false);

    const writes = f.writes.length;
    assert.notEqual(await f.api.runLargeSummary({ manual: true }), true);
    assert.equal(f.writes.length, writes);
    assert.equal(f.sandbox.__fixtures.calls, 1);
    f.context.chat.push({ ...original[0], mes: '新消息' });
    const updated = structuredClone(f.context.chat);
    assert.equal(await f.sandbox.window.MeowLargeSummary.runManual({ hideAfter: false }), true);
    assert.equal(f.sandbox.__fixtures.calls, 2);
    assert.equal(bookEntry(f).extensions.auto_large_summary.sourceEnd, 100);
    assert.match(bookEntry(f).content, /第2次记忆/);
    await f.api.evaluate('recoverLatestSummary("undo-restore")');
    const restored = bookEntry(f);
    assert.equal(restored.content, first.content);
    assert.equal(restored.extensions.auto_large_summary.sourceEnd, 99);
    assert.equal(restored.extensions.auto_large_summary.records.at(-1).undone, true);
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceEnd, 99);
    assert.deepEqual(f.context.chat, updated);
    assert.deepEqual(f.executed, []);
    assert.equal(f.sandbox.__fixtures.calls, 2);
});

test('home and integration pause generation and offer the chat backup when the world book disappears', async () => {
    const { f } = await summarizedChat();
    const c = overviewControls(f);
    f.controls.set('.als-next-action', { dataset: {} });
    f.api.evaluate(`integrationReady = true; __fixtures.calls = 0;
        requestMainApiSummary = async () => { __fixtures.calls++; return 'unexpected'; };`);
    await f.deleteBook();
    assert.equal(f.send(), true);
    const writes = f.writes.length;
    f.api.evaluate('syncActionState()');
    const api = f.sandbox.window.MeowLargeSummary;
    assert.equal(c('.als-next-action').dataset.action, 'restore-backup');
    assert.equal(c('.als-next-action').disabled, false);
    assert.equal(c('.als-run').hidden, true);
    assert.equal(api.getState().paused, true);
    assert.match(api.getState().message, /世界书.*丢失/);
    assert.equal(await api.runManual(), false);
    assert.equal(f.writes.length, writes);
    assert.equal(f.sandbox.__fixtures.calls, 0);
});

test('home offers an offline save after a failed write is checked and keeps the no-hide choice', async () => {
    const f = await fixture({ apiMode: 'external' });
    f.prepareSummary();
    const c = overviewControls(f);
    f.controls.set('.als-next-action', { dataset: {} });
    f.controls.set('.als-resume', {});
    f.api.evaluate(`integrationReady = true; __fixtures.calls = 0;
        requestMainApiSummary = async () => { __fixtures.calls++; return '离线待保存正文'; };`);
    const api = f.sandbox.window.MeowLargeSummary;
    api.setExternalRoute({ id: 'test', label: 'test', resolve: async () => ({ chat_completion_source: 'custom', model: 'test' }) });
    const save = f.context.saveWorldInfo;
    f.context.saveWorldInfo = async () => { throw new Error('write failed'); };
    assert.equal(await api.runManual({ hideAfter: false }), false);
    api.setExternalRoute(null);
    assert.equal(c('.als-next-action').dataset.action, 'book-check');
    assert.match(api.getState().message, /确认|核对/);
    f.context.saveWorldInfo = save;
    f.api.evaluate('reconcileArchiveMetadata(getContext().chatMetadata.auto_large_summary, null); syncActionState()');
    assert.equal(c('.als-next-action').dataset.action, 'resume');
    assert.equal(c('.als-next-action').disabled, false);
    assert.match(c('.als-next-action').textContent, /保存/);
    assert.equal(api.getState().paused, true);
    assert.equal(await f.api.evaluate('resumeSummaryJob()'), true);
    assert.equal(bookEntry(f).content, '离线待保存正文');
    assert.deepEqual(f.executed, []);
    assert.equal(f.sandbox.__fixtures.calls, 1);
});

test('hide covered originals uses only visible verified floors, never a provider, and remains reversible', async () => {
    const f = await fixture({ autoEnabled: false, keepRecent: 100, hideAfter: false });
    f.prepareSummary();
    f.context.chat = Array.from({ length: 100 }, (_, i) => ({ ...f.context.chat[i % 2], mes: '楼层 ' + i }));
    f.context.chat[5].is_system = true;
    f.controls.set('.als-hide-covered', {});
    f.api.evaluate(`integrationReady = true; __fixtures.calls = 0;
        requestMainApiSummary = async () => '第' + (++__fixtures.calls) + '次记忆';`);
    assert.equal(await f.sandbox.window.MeowLargeSummary.runManual(), true);
    assert.equal(f.controls.get('.als-hide-covered').hidden, true);
    f.api.evaluate("settings.keepRecent = 8; settings.apiMode = 'external'; syncActionState()");
    assert.equal(f.controls.get('.als-hide-covered').hidden, false);
    await f.api.evaluate('recoverLatestSummary("hide-covered")');
    assert.deepEqual(f.executed, ['/hide 0-4', '/hide 6-91']);
    assert.equal(f.context.chatMetadata.auto_large_summary.lastSummarizedThrough, 91);
    const meta = bookEntry(f).extensions.auto_large_summary;
    assert.equal(meta.coveredTo, 91);
    assert.equal(meta.records.at(-1).coveredTo, 91);
    assert.equal(meta.sourceEnd, 99);
    assert.equal(meta.lastOperation.result.newHidden, 91);
    assert.equal(f.context.chat.filter(m => !m.is_system).length, 8);
    f.context.chat.push(...Array.from({ length: 15 }, (_, i) => ({ mes: '追加' + i })));
    await f.api.evaluate('recoverLatestSummary("hide-covered")');
    assert.equal(f.executed.at(-1), '/hide 92-99');
    assert.equal(f.context.chat.filter(m => !m.is_system).length, 15);
    await f.api.evaluate('recoverLatestSummary("undo-restore")');
    assert.deepEqual(f.context.chat.flatMap((m, i) => m.is_system ? [i] : []), [5]);
    assert.equal(f.sandbox.__fixtures.calls, 1);
});

test('keep visible after partial hide restores only this operation and ends the pending retry', async () => {
    const f = await fixture({ autoEnabled: false });
    f.prepareSummary();
    f.context.chat[2].is_system = true;
    const execute = f.context.executeSlashCommandsWithOptions.bind(f.context);
    f.context.executeSlashCommandsWithOptions = async () => {
        await execute('/hide 0-4');
        throw new Error('partial');
    };
    f.controls.set('.als-keep-visible', {});
    f.controls.set('.als-next-action', { dataset: {} });
    await f.api.runLargeSummary({ manual: true });
    assert.equal(f.controls.get('.als-keep-visible').hidden, false);
    f.context.executeSlashCommandsWithOptions = execute;
    await f.api.evaluate('recoverLatestSummary("keep-visible")');
    assert.deepEqual(f.executed, ['/hide 0-4', '/unhide 0-1', '/unhide 3-4']);
    const meta = bookEntry(f).extensions.auto_large_summary;
    assert.equal(meta.lastOperation.phase, 'complete');
    assert.equal(meta.lastOperation.changes.length, 0);
    assert.equal(meta.coveredTo, -1);
    assert.equal(f.controls.get('.als-next-action').dataset.action, 'view-current');
    assert.equal(f.controls.get('.als-keep-visible').hidden, true);
    await f.api.evaluate('recoverLatestSummary("retry")');
    assert.equal(f.executed.length, 3);
});

for (const cause of ['swipe', 'epoch', 'edited book', 'cancel', 'injection']) {
    test('hide covered originals stops before changing visibility on ' + cause, async () => {
        const f = await fixture({ autoEnabled: false });
        f.prepareSummary();
        assert.equal(await f.api.runLargeSummary({ manual: true, hideAfter: false }), true);
        if (cause === 'edited book') {
            const data = structuredClone(f.writes.at(-1).data);
            data.entries[0].content = '用户手动更新的正文';
            await f.context.saveWorldInfo(f.api.state().settings.worldBookName, data);
        }
        const writes = f.writes.length;
        if (cause === 'swipe') f.context.chat[4].swipe_id = 3;
        if (cause === 'epoch') f.context.chatMetadata.auto_large_summary.visibilityEpoch = 'changed';
        if (cause === 'cancel') f.sandbox.window.confirm = () => false;
        if (cause === 'injection') f.api.evaluate("verifySummaryInjection = async () => { throw new Error('missing'); }");
        await f.api.evaluate('recoverLatestSummary("hide-covered")');
        assert.deepEqual(f.executed, []);
        if (cause === 'injection') assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.phase, 'saved');
        else assert.equal(f.writes.length, writes);
    });
}

test('resume stops when preparing the archive confirms a compact job already committed before reload', async () => {
    const storage = new Map();
    const f = await fixture({}, storage);
    f.prepareSummary();
    assert.equal(await f.api.runLargeSummary({ manual: true }), true);
    const previousMetadata = structuredClone(f.context.chatMetadata);
    const save = f.context.saveWorldInfo;
    f.context.saveWorldInfo = async (...args) => {
        await save(...args);
        throw new Error('response lost after commit');
    };
    f.api.evaluate('requestMainApiSummary = async () => "已保存的合并正文"');
    await f.api.runLargeSummary({ operation: 'compact' });
    const job = f.api.evaluate('summaryJob("archive-a")');
    assert.equal(job.result, '已保存的合并正文');
    assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.jobId, job.id);

    // The browser restored the old chat metadata. Resume races the initial
    // world-book check, so keep the real prepareArchiveEntries on this pass.
    const g = await fixture({}, storage);
    g.context.chatMetadata = previousMetadata;
    g.context.chat = structuredClone(f.context.chat);
    await g.context.saveWorldInfo(g.api.state().settings.worldBookName, f.sandbox.__fixtures.book());
    g.api.evaluate(`ensureWorldBook = async () => __fixtures.book();
        activateWorldBook = async () => {};
        updateWorldBookStatus = async () => {};
        renderDirectory = async () => {};
        waitForCurrentGeneration = async () => true;
        __fixtures.calls = 0;
        requestMainApiSummary = async () => { __fixtures.calls++; return '不应覆盖已保存的合并正文'; };`);
    await g.api.evaluate('resumeSummaryJob()');
    assert.equal(g.sandbox.__fixtures.calls, 0);
    assert.equal(g.api.evaluate('summaryJob("archive-a")'), null);
    assert.equal(bookEntry(g).content, job.result);
    assert.equal(bookEntry(g).extensions.auto_large_summary.round, 2);
    assert.equal(g.context.chatMetadata.auto_large_summary.round, 2);
    assert.deepEqual(g.executed, []);
});

test('identical merged text from an older round cannot confirm a new save or authorize hiding', async () => {
    const f = await fixture({ mode: 'merged', keepRecent: 20, autoEnabled: false });
    f.prepareSummary();
    f.api.evaluate('requestMainApiSummary = async () => "两次相同的正文"');
    assert.equal(await f.api.runLargeSummary({ manual: true, hideAfter: false }), true);
    const first = bookEntry(f);
    f.context.chat.push({ ...f.context.chat[0], mes: '新增原文' });
    const visible = structuredClone(f.context.chat);
    f.context.saveWorldInfo = async () => {}; // Host acknowledges the write but returns the old book.
    assert.notEqual(await f.api.runLargeSummary({ manual: true, hideAfter: true }), true);
    assert.deepEqual(f.executed, []);
    assert.deepEqual(f.context.chat, visible);
    assert.deepEqual(bookEntry(f), first);
    assert.equal(f.context.chatMetadata.auto_large_summary.round, 1);
    assert.equal(f.context.chatMetadata.auto_large_summary.sourceEnd, 29);
    assert.equal(f.context.chatMetadata.auto_large_summary.pendingSummarySave, true);
    assert.equal(f.api.evaluate('summaryJob("archive-a").result'), first.content);
});

test('an edit during route resolution cannot put another source into segmented progress or a later save', async () => {
    const f = await fixture({ apiMode: 'external', keepRecent: 2, summaryStrategy: 'segmented' });
    prepareLongSummary(f);
    const original = f.context.chat[0].mes;
    let resolutions = 0;
    f.sandbox.window.MeowLargeSummary.setExternalRoute({
        id: 'test', label: 'test',
        resolve: async () => {
            if (++resolutions === 1) {
                f.context.chat[0].mes = '临时改写的原文';
                f.api.evaluate('onChatContentChanged(0)');
            }
            return { chat_completion_source: 'custom', model: 'test', max_input_tokens: 12000 };
        },
    });
    f.api.evaluate(`__fixtures.calls = 0; requestMainApiSummary = async (_, prompt) => {
        __fixtures.calls++;
        return prompt.includes('临时改写的原文') ? '临时改写的原文' : '原始剧情';
    };`);
    assert.notEqual(await f.api.runLargeSummary({ manual: true, hideAfter: false }), true);
    assert.equal(resolutions, 1);
    assert.equal(f.sandbox.__fixtures.calls, 0);
    assert.equal(f.writes.length, 0);
    assert.ok(!f.api.evaluate('summaryJob("archive-a")?.result'));
    f.context.chat[0].mes = original;
    f.api.evaluate('onChatContentChanged(0)');
    const resumed = f.api.evaluate('summaryJob("archive-a")')
        ? await f.api.evaluate('resumeSummaryJob()')
        : await f.api.runLargeSummary({ manual: true, hideAfter: false });
    assert.equal(resumed, true);
    assert.ok(f.sandbox.__fixtures.calls > 1);
    assert.match(bookEntry(f).content, /原始剧情/);
    assert.doesNotMatch(bookEntry(f).content, /临时改写的原文/);
    assert.deepEqual(f.executed, []);
});

for (const scenario of ['verified', 'different endpoint', 'different reference', 'cancel', 'save failed', 'pending task']) {
    test('legacy secondary cleanup after a host-managed request — ' + scenario, async () => {
        const f = await fixture({ apiMode: 'external', secondaryUrl: 'https://old.test/v1', secondaryKey: 'fixture-key',
            secondaryModel: 'fixture-model', secondaryModels: ['fixture-model'] });
        f.prepareSummary({ nativeRequest: true });
        let reference = 'fixture-reference';
        let calls = 0;
        const fields = () => ({ chat_completion_source: 'custom', model: 'fixture-model', secret_id: reference,
            custom_url: scenario === 'different endpoint' ? 'https://other.test/v1' : 'https://old.test/v1' });
        f.sandbox.window.MeowLargeSummary.setExternalRoute({ id: 'host', label: 'fixture', resolve: async () => fields() });
        const original = f.sandbox.fetch;
        f.sandbox.fetch = async (url, init) => {
            if (!url.includes('/generate')) return original(url, init);
            calls++;
            assert.doesNotMatch(init.body, /fixture-key/);
            assert.equal(JSON.parse(init.body).secret_id, 'fixture-reference');
            return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '连接成功，生成完整记忆' } }] });
        };
        f.context.mainApi = 'openai';
        f.context.generate = async () => {
            f.api.onGenerationAfterCommands('quiet', {}, false);
            const payload = { type: 'quiet', model: 'main-model', messages: [{ role: 'user', content: '资料' }] };
            f.api.onMainApiRequest(payload);
            const response = await f.sandbox.fetch('/api/backends/chat-completions/generate', { body: JSON.stringify(payload) });
            return (await response.json()).choices[0].message.content;
        };
        assert.equal(await f.api.evaluate('clearVerifiedSecondary()'), false, 'registration alone is insufficient');
        assert.equal(await f.api.runLargeSummary({ manual: true, hideAfter: false }), true);
        assert.equal(f.api.state().settings.secondaryKey, 'fixture-key', 'generation does not delete the previous connection');
        if (scenario === 'different reference') reference = 'changed';
        if (scenario === 'cancel') f.sandbox.window.confirm = () => false;
        if (scenario === 'save failed') f.sandbox.__fixtures.native.saveSettings = async () => { throw new Error('failed'); };
        if (scenario === 'pending task') f.api.evaluate('summaryJobs.set("other-chat", {version:1})');
        const verified = scenario === 'verified';
        assert.equal(await f.api.evaluate('clearVerifiedSecondary()'), verified);
        assert.equal(f.api.state().settings.secondaryKey, verified ? '' : 'fixture-key');
        assert.equal(f.api.state().settings.secondaryUrl, verified ? '' : 'https://old.test/v1');
        assert.equal(f.api.state().settings.apiMode, 'external');
        assert.doesNotMatch(JSON.stringify(f.savedPreferences), /fixture-reference/);
        assert.equal(calls, 1);
    });
}

test('default keep-visible applies to automatic runs and a manual override lasts one round', async () => {
    const f = await fixture({ autoEnabled: true, hideAfter: false, keepRecent: 8 });
    f.prepareSummary();
    f.api.evaluate('integrationReady = true');
    assert.equal(await f.api.runLargeSummary(), true);
    assert.equal(bookEntry(f).extensions.auto_large_summary.sourceEnd, 29);
    assert.deepEqual(f.executed, []);
    f.context.chat.push({ mes: '新的剧情' });
    const api = f.sandbox.window.MeowLargeSummary;
    assert.equal(await api.runManual({ mode: 'merged', hideAfter: true }), true);
    assert.deepEqual(f.executed, ['/hide 0-22']);
    assert.equal(f.api.state().settings.hideAfter, false);
    f.context.chat.push({ mes: '再添一条' });
    assert.equal(await api.runManual(), true);
    assert.deepEqual(f.executed, ['/hide 0-22']);
    assert.equal(bookEntry(f).extensions.auto_large_summary.coveredTo, 22);
    assert.equal(bookEntry(f).extensions.auto_large_summary.sourceEnd, 31);
    await assert.rejects(api.runManual({ hideAfter: 'false' }), /布尔/);
});

test('a small positive batch budget is respected while migrating a legacy custom cap keeps its original floor', async () => {
    const f = await fixture({ batchInputTokens: 2048 });
    assert.equal(f.api.evaluate('summaryInputBudget(48000)'), 2048);
    f.api.evaluate('settingsDraft.batchInputTokens = 1800; scheduleChatSync = async () => {};');
    await f.api.saveSettingsDraft();
    assert.equal(f.savedPreferences.at(-1).auto_large_summary.batchInputTokens, 1800);
    const g = await fixture({ inputCap: 'custom', inputCapTokens: 2048 });
    assert.equal(g.api.evaluate('summaryInputBudget(48000)'), 4000);
});

test('sparse saved originals can be hidden without spanning missing or pre-hidden messages', async () => {
    const f = await fixture({ keepRecent: 2 });
    f.prepareSummary();
    const chat = new Array(12);
    chat[0] = { mes: '开头' };
    chat[3] = { mes: '手动隐藏的内容', is_system: true };
    chat[4] = { mes: '中间' };
    chat[8] = { mes: '尾声' };
    chat[11] = { mes: '结尾' };
    f.context.chat = chat;
    assert.equal(await f.api.runLargeSummary({ manual: true, hideAfter: false }), true);
    await f.api.evaluate('recoverLatestSummary("hide-covered")');
    assert.deepEqual(f.executed, ['/hide 0-0', '/hide 4-4']);
    await f.api.evaluate('recoverLatestSummary("restore")');
    assert.deepEqual(f.executed.slice(2), ['/unhide 0-0', '/unhide 4-4']);
    assert.equal(chat[3].is_system, true);
    assert.equal(6 in chat, false);
});

for (const scenario of ['failed hide', 'failed undo restore', 'cancel']) {
    test('finish visibility after manual changes preserves the current floors — ' + scenario, async () => {
        const f = await fixture({ autoEnabled: false, liteChecks: true });
        f.prepareSummary();
        f.api.evaluate(`__fixtures.calls = 0;
            requestMainApiSummary = async () => '第' + (++__fixtures.calls) + '次总结';`);
        const undo = scenario === 'failed undo restore';
        const execute = f.context.executeSlashCommandsWithOptions.bind(f.context);
        const fail = async () => { throw new Error('visibility command failed'); };
        if (undo) {
            assert.equal(await f.api.runLargeSummary({ manual: true }), true);
            f.context.chat.push(...Array.from({ length: 12 }, (_, i) => ({ mes: '后续剧情 ' + i })));
            assert.equal(await f.api.runLargeSummary({ manual: true }), true);
            f.context.executeSlashCommandsWithOptions = fail;
            await f.api.evaluate('recoverLatestSummary("undo-restore")');
        } else {
            f.context.executeSlashCommandsWithOptions = fail;
            await f.api.runLargeSummary({ manual: true });
        }
        f.context.executeSlashCommandsWithOptions = execute;
        const command = undo ? 'unhide' : 'hide';
        const manual = { callback: (_args, range) => execute('/' + command + ' ' + range) };
        f.context.SlashCommandParser = { commands: { [command]: manual } };
        f.api.installVisibilityCommandHooks();
        await manual.callback({}, undo ? '10-21' : '15-15');
        const before = bookEntry(f);
        const op = before.extensions.auto_large_summary.lastOperation;
        if (undo) assert.equal(op.combinedRestorePending, true);
        else assert.equal(op.phase, 'saved');
        assert.notEqual(op.manualEpoch, f.context.chatMetadata.auto_large_summary.visibilityEpoch);
        const original = structuredClone(f.context.chat);
        const commands = [...f.executed];
        const writes = f.writes.length;
        const calls = f.sandbox.__fixtures.calls;
        let confirms = 0;
        f.sandbox.window.confirm = () => { confirms++; return scenario !== 'cancel'; };
        await f.api.evaluate('recoverLatestSummary("finish-visibility")');
        assert.equal(confirms, 1);
        assert.equal(f.api.state().sendLockDepth, 0);
        assert.equal(f.sandbox.__fixtures.calls, calls);
        assert.deepEqual(f.executed, commands);
        assert.deepEqual(f.context.chat, original);
        assert.equal(bookEntry(f).content, before.content);
        if (scenario === 'cancel') {
            assert.equal(f.writes.length, writes);
            assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.phase, 'saved');
            return;
        }
        const finished = bookEntry(f).extensions.auto_large_summary.lastOperation;
        assert.equal(finished.phase, undo ? 'undone' : 'complete');
        assert.ok(!finished.combinedRestorePending);
        f.context.chat.push({ mes: '新剧情' });
        assert.equal(await f.api.runLargeSummary({ manual: true, hideAfter: false }), true);
        assert.equal(f.sandbox.__fixtures.calls, calls + 1);
    });
}

for (const scenario of ['normal', 'deferred', 'compact', 'compress', 'inherited', 'legacy', 'mismatched']) {
    test('segmented summaries include older newly visible originals before hiding — ' + scenario, async () => {
        const f = await fixture({ autoEnabled: false, keepRecent: 8, summaryStrategy: 'segmented', batchInputTokens: 4000 });
        f.prepareSummary();
        f.context.getTokenCountAsync = async text => text.length;
        f.context.chat[1].mes = 'PREVIOUS_VISIBLE' + 'A'.repeat(6000);
        f.context.chat[3].mes = 'NEWLY_VISIBLE';
        f.context.chat[3].is_system = true;
        f.context.chat[5].mes = 'STILL_HIDDEN';
        f.context.chat[5].is_system = true;
        f.api.evaluate(`__fixtures.requests = [];
            requestMainApiSummary = async (_, prompt, options) => {
                __fixtures.requests.push({ prompt, sourceOnly: options.sourceOnly });
                return '已整理的记忆';
            };`);
        const requests = f.sandbox.__fixtures.requests;
        assert.equal(await f.api.runLargeSummary({ manual: true, hideAfter: false }), true);
        assert.ok(requests.length > 1 && requests.every(r => r.sourceOnly));
        assert.ok(requests.some(r => r.prompt.includes('PREVIOUS_VISIBLE')));
        assert.ok(requests.every(r => !r.prompt.includes('NEWLY_VISIBLE') && !r.prompt.includes('STILL_HIDDEN')));
        if (['compact', 'compress'].includes(scenario)) {
            assert.equal(await f.api.runLargeSummary({ operation: scenario }), true);
        }
        if (['inherited', 'legacy', 'mismatched'].includes(scenario)) {
            const data = structuredClone(f.writes.at(-1).data);
            const meta = data.entries[0].extensions.auto_large_summary;
            delete meta.lastOperation;
            if (scenario === 'legacy') delete meta.records[0].visibleRanges;
            if (scenario === 'mismatched') meta.records[0].sourceDigest = 'different revision';
            await f.context.saveWorldInfo(f.api.state().settings.worldBookName, data);
        }
        const execute = f.context.executeSlashCommandsWithOptions.bind(f.context);
        f.context.SlashCommandParser = { commands: { unhide: { callback: async (_args, range) => execute('/unhide ' + range) } } };
        f.api.installVisibilityCommandHooks();
        await f.context.SlashCommandParser.commands.unhide.callback({}, '3-3');
        f.context.chat.push({ mes: 'NEW_FLOOR' + 'Z'.repeat(6000), is_system: false });
        requests.length = 0;
        const deferred = scenario === 'deferred';
        assert.equal(await f.api.runLargeSummary({ manual: true, hideAfter: !deferred }), true);
        assert.ok(requests.length > 1 && requests.every(r => r.sourceOnly));
        assert.equal(requests.filter(r => r.prompt.includes('NEWLY_VISIBLE')).length, 1);
        assert.ok(requests.some(r => r.prompt.includes('NEW_FLOOR')));
        assert.ok(requests.every(r => !r.prompt.includes('STILL_HIDDEN')));
        assert.equal(requests.some(r => r.prompt.includes('PREVIOUS_VISIBLE')), ['legacy', 'mismatched'].includes(scenario));
        if (deferred) {
            const calls = requests.length;
            assert.equal(f.context.chat[3].is_system, false);
            await f.api.evaluate('recoverLatestSummary("hide-covered")');
            assert.equal(requests.length, calls);
        }
        assert.equal(f.context.chat[3].is_system, true);
        await f.api.evaluate('recoverLatestSummary("restore")');
        assert.equal(f.context.chat[3].is_system, false);
        assert.equal(f.context.chat[5].is_system, true);
    });
}

for (const segmented of [false, true]) {
    test('checkpoint update reads newly visible floors even without a suffix, segmented=' + segmented, async () => {
        const f = await fixture({ autoEnabled: false, keepRecent: 8, summaryStrategy: segmented ? 'segmented' : 'single',
            batchInputTokens: segmented ? 4000 : 100000 });
        f.prepareSummary();
        f.context.getTokenCountAsync = async text => text.length;
        f.context.chat[3].mes = '补读旧剧情' + (segmented ? '资料'.repeat(4500) : '');
        f.context.chat[3].is_system = true;
        f.context.chat[4].mes = '仍然隐藏的剧情';
        f.context.chat[4].is_system = true;
        f.context.chat[5].mes = '之前已读的剧情';
        assert.equal(await f.api.runLargeSummary({ manual: true, hideAfter: false }), true);
        f.context.chat[3].is_system = false;
        f.api.evaluate(`__fixtures.calls = [];
            requestMainApiSummary = async (_, prompt) => { __fixtures.calls.push(prompt); return '补全后的记忆'; };`);
        let question;
        const update = () => f.api.runLargeSummary({ operation: 'rebuild', confirmUpdate: true });
        f.sandbox.window.confirm = text => { question = text; return false; };
        assert.equal(await update(), false);
        assert.match(question, /补读.*3.*1 条可见原文/);
        assert.doesNotMatch(question, /不调用模型/);
        assert.equal(f.sandbox.__fixtures.calls.length, 0);
        assert.deepEqual(f.executed, []);
        f.sandbox.window.confirm = () => true;
        assert.equal(await update(), true);
        const calls = f.sandbox.__fixtures.calls;
        assert.equal(calls.length > 1, segmented);
        assert.match(calls.join(''), /补读旧剧情/);
        assert.doesNotMatch(calls.join(''), /仍然隐藏的剧情|之前已读的剧情/);
        assert.equal(f.context.chat[3].is_system, true);
        await f.api.evaluate('recoverLatestSummary("restore")');
        assert.equal(f.context.chat[3].is_system, false);
        assert.equal(f.context.chat[4].is_system, true);
    });
}

test('finish visibility refuses a newer world book operation after confirmation', async () => {
    const f = await fixture({ autoEnabled: false });
    f.prepareSummary();
    f.context.executeSlashCommandsWithOptions = async () => { throw new Error('failed hide'); };
    await f.api.runLargeSummary({ manual: true });
    f.context.chatMetadata.auto_large_summary.visibilityEpoch = 'manual-change';
    f.controls.set('.als-next-action', { dataset: {} });
    f.api.evaluate('syncActionState()');
    assert.equal(f.controls.get('.als-next-action').dataset.action, 'finish-visibility');
    assert.equal(f.controls.get('.als-next-action').disabled, false);
    const data = structuredClone(f.writes.at(-1).data);
    data.entries[0].extensions.auto_large_summary.lastOperation.id = 'a-different-operation';
    const writes = f.writes.length;
    f.sandbox.window.confirm = () => {
        void f.context.saveWorldInfo(f.api.state().settings.worldBookName, data);
        return true;
    };
    await f.api.evaluate('recoverLatestSummary("finish-visibility")');
    assert.equal(f.writes.length, writes + 1);
    assert.equal(bookEntry(f).extensions.auto_large_summary.lastOperation.phase, 'saved');
    assert.deepEqual(f.executed, []);
});
