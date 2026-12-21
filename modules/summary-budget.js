// The host builds the full-context prompt. Once we send dedicated source
// batches, only the receiving model and the user's cap limit their size.
export function planSummaryBudget(settings, hostBudget, maxInputTokens = null) {
    const cap = settings.batchInputTokens;
    const host = Number.isFinite(hostBudget) && hostBudget >= 1 ? Math.floor(hostBudget) : null;
    const manual = settings.batchBudgetMode === 'manual';
    const assembly = host && !manual ? Math.max(1, Math.floor(host * 0.7)) : host;
    const route = settings.apiMode === 'external' && Number.isSafeInteger(maxInputTokens) && maxInputTokens > 0
        ? maxInputTokens : null;
    const limit = settings.apiMode === 'main' ? assembly : route;
    const batch = Math.min(cap, limit ?? cap);
    const native = Math.min(batch, assembly ?? batch);
    return { batch, native, host, route, manual };
}

export function describeSummaryBudget(settings, plan) {
    const { batch, native, host, route, manual } = plan;
    const cap = settings.batchInputTokens;
    const main = settings.apiMode === 'main';
    const connection = settings.apiMode === 'secondary' ? '副 API' : '外部线路';
    const hostLimit = manual ? '主连接可用输入' : '主连接可用输入的 70%';
    const source = batch < cap ? (main ? hostLimit : '外部线路声明的输入上限') : '单批上限';
    const lines = [`每批最多 ${batch.toLocaleString()} token，按${source}计算。`];
    if (!main && !route) lines.push(`${connection}输入容量未知，请核对模型限制。`);
    if (!host) lines.push('主连接可用输入未知。');
    else if (native < batch) lines.push(`完整上下文按${hostLimit}规划，最多 ${native.toLocaleString()} token。超出时按资料分段。`);
    return lines.join('');
}

export function normalizeRounds(value, fallback) {
    const count = positiveTokenLimit(value, 0);
    return count <= 6 && count > 0 ? count : fallback;
}

export function positiveTokenLimit(value, fallback) {
    if (typeof value !== 'string' && typeof value !== 'number') return fallback;
    const tokens = Number(value);
    return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : fallback;
}

// Count model text only. Never hand the tokenizer request headers, connection
// details, images, or the serialized request body.
export function summaryPayloadText(payload, shielded = false) {
    if (!Array.isArray(payload.messages)) return payload.prompt ?? payload.input;
    const parts = [];
    for (const message of payload.messages) {
        if (typeof message.content === 'string') parts.push(message.content);
        else if (Array.isArray(message.content)) {
            for (const part of message.content) if (typeof part?.text === 'string') parts.push(part.text);
        }
        if (shielded && message.tool_calls) parts.push(JSON.stringify(message.tool_calls));
    }
    if (shielded && payload.tools) parts.push(JSON.stringify(payload.tools));
    return parts.join('\n\n');
}
