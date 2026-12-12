/******/ (() => { // webpackBootstrap
/******/ 	var __webpack_modules__ = ({

/***/ 5105:
/***/ ((module, __unused_webpack_exports, __nccwpck_require__) => {

/* module decorator */ module = __nccwpck_require__.nmd(module);
const https = __nccwpck_require__(5692);

const ConversationalFeedback = __nccwpck_require__(9565);
const InlineSuggestion = __nccwpck_require__(9829);
const FeedbackLearning = __nccwpck_require__(9161);
const SecurityCheck = __nccwpck_require__(7432);
const ModelRouter = __nccwpck_require__(2162);
const { calculateSimilarity, findSimilarThread } = __nccwpck_require__(8943);
const {
  normalizeReviewMode,
  resolveReviewMode,
  parseReviewState,
  buildReviewStateMarker,
  selectRotatingAuditFiles,
  buildScopeNotice,
} = __nccwpck_require__(5742);

let core;
let github;

async function loadActionsToolkit() {
  if (!core || !github) {
    [core, github] = await Promise.all([
      Promise.all(/* import() */[__nccwpck_require__.e(119), __nccwpck_require__.e(421)]).then(__nccwpck_require__.bind(__nccwpck_require__, 6421)),
      Promise.all(/* import() */[__nccwpck_require__.e(119), __nccwpck_require__.e(157)]).then(__nccwpck_require__.bind(__nccwpck_require__, 157)),
    ]);
  }
}

const ZAI_API_URL = 'https://api.z.ai/api/coding/paas/v4/chat/completions';
const COMMENT_MARKER = '<!-- zai-code-review -->';
const ERR_PREFIX = 'Z.ai API: ';
const MAX_RESPONSE_SIZE = 1024 * 1024;
const MAX_COMMENT_SIZE = 65000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_MAX_OUTPUT_TOKENS = 32768;
const DEFAULT_REASONING_EFFORT = 'high';
const LOW_REASONING_EFFORT = 'low';
const PER_PAGE = 100;
const DEFAULT_MAX_CHUNK_SIZE = 25000;
const MIN_FALLBACK_CHUNK_SIZE = 4000;
const DEFAULT_UNCHANGED_AUDIT_CHARS = 25000;
const MAX_COMPARE_FILES = 300;
const MAX_LISTED_FILES = 20;
const RETRY_CONFIG = {
  maxRetries: 3,
  baseDelayMs: 15000,
  maxDelayMs: 60000,
  jitterRatio: 0.2,
};

function matchesPattern(filename, pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\x00')
    .replace(/\*\*/g, '\x01')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\x00/g, '(?:.*/)?')
    .replace(/\x01/g, '.*');
  const regex = new RegExp(`^${escaped}$`);
  const basename = filename.split('/').pop();
  return regex.test(filename) || regex.test(basename);
}

function filterFiles(files, excludePatterns) {
  if (!excludePatterns || excludePatterns.length === 0) {
    return files;
  }
  return files.filter(file => !excludePatterns.some(pattern => {
    return matchesPattern(file.filename, pattern);
  }));
}

function limitFilesByDiffChars(files, maxDiffChars) {
  if (!Number.isInteger(maxDiffChars) || maxDiffChars <= 0) {
    return { files, skippedFiles: [] };
  }

  const includedFiles = [];
  const skippedFiles = [];
  let totalChars = 0;

  for (const file of files) {
    if (!file.patch) {
      continue;
    }
    const entrySize = file.patch.length + file.filename.length + 50;
    if (totalChars + entrySize > maxDiffChars) {
      skippedFiles.push(file.filename);
      continue;
    }
    includedFiles.push(file);
    totalChars += entrySize;
  }

  return { files: includedFiles, skippedFiles };
}

function hashString(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return hash.toString(36);
}

async function getChangedFiles(octokit, owner, repo, pullNumber) {
  const files = [];
  let page = 1;
  while (true) {
    const { data, headers } = await octokit.rest.pulls.listFiles({
      owner,
      repo,
      pull_number: pullNumber,
      per_page: PER_PAGE,
      limit: PER_PAGE,
      page,
    });
    files.push(...data);
    const hasNextPage = /<[^>]+>;\s*rel="?next"?/i.test(headers?.link || '');
    if (!hasNextPage && data.length < PER_PAGE) break;
    page++;
  }

  if (files.length === 0 || files.some(file => Object.hasOwn(file, 'patch'))) {
    return files;
  }

  try {
    const { data } = await octokit.request(
      'GET /repos/{owner}/{repo}/pulls/{pull_number}.diff',
      { owner, repo, pull_number: pullNumber }
    );
    return hydratePatchesFromUnifiedDiff(files, data);
  } catch (err) {
    core.warning(`Could not fetch the pull request diff: ${err.message}`);
    return files;
  }
}

async function getIncrementalFiles(octokit, owner, repo, baseSha, headSha) {
  try {
    const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
      owner,
      repo,
      basehead: `${baseSha}...${headSha}`,
      per_page: PER_PAGE,
    });
    if (!['ahead', 'identical'].includes(data.status)) {
      return {
        safe: false,
        files: [],
        reason: `the previous reviewed commit is ${data.status || 'not an ancestor'}`,
      };
    }
    if ((data.files || []).length >= MAX_COMPARE_FILES) {
      return {
        safe: false,
        files: [],
        reason: `the incremental comparison reached GitHub's ${MAX_COMPARE_FILES}-file limit`,
      };
    }
    return { safe: true, files: data.files || [], reason: '' };
  } catch (err) {
    core?.warning(`Could not compare the previous reviewed commit: ${err.message}`);
    return { safe: false, files: [], reason: 'the incremental comparison failed' };
  }
}

function hydratePatchesFromUnifiedDiff(files, diff) {
  if (typeof diff !== 'string' || !diff.startsWith('diff --git ')) {
    return files;
  }

  const sections = diff
    .split(/^diff --git /m)
    .slice(1)
    .map(section => `diff --git ${section}`);

  // File metadata and diff sections use the same git-diff order. Refuse to
  // associate them when the provider returns an unexpected representation.
  if (sections.length !== files.length) {
    return files;
  }

  return files.map((file, index) => {
    const hunk = sections[index].match(/^@@[^\n]*(?:\n|$)/m);
    return hunk ? { ...file, patch: sections[index].slice(hunk.index).trimEnd() } : file;
  });
}

function splitPatchAtLineBoundary(patch, maxChunkSize) {
  const parts = [];
  let offset = 0;

  while (offset < patch.length) {
    let end = Math.min(offset + maxChunkSize, patch.length);
    if (end < patch.length) {
      const newline = patch.lastIndexOf('\n', end);
      if (newline > offset + Math.floor(maxChunkSize / 2)) {
        end = newline + 1;
      }
    }
    parts.push(patch.slice(offset, end));
    offset = end;
  }

  return parts;
}

function expandOversizedFiles(files, maxChunkSize) {
  return files.flatMap(file => {
    if (!file.patch || file.patch.length <= maxChunkSize) {
      return [file];
    }

    const parts = splitPatchAtLineBoundary(file.patch, maxChunkSize);
    return parts.map((patch, index) => ({
      ...file,
      patch,
      splitPart: index + 1,
      splitTotal: parts.length,
      originalPatchLength: file.patch.length,
    }));
  });
}

function splitIntoChunks(files, maxChunkSize = DEFAULT_MAX_CHUNK_SIZE) {
  const boundedChunkSize = Number.isInteger(maxChunkSize) && maxChunkSize > 0
    ? maxChunkSize
    : DEFAULT_MAX_CHUNK_SIZE;
  const filesWithPatches = expandOversizedFiles(
    files.filter(f => f.patch),
    boundedChunkSize
  );

  if (filesWithPatches.length === 0) return [];

  const chunks = [];
  let currentChunk = [];
  let currentSize = 0;

  for (const file of filesWithPatches) {
    const fileSize = file.patch.length;

    if (currentSize + fileSize > boundedChunkSize && currentChunk.length > 0) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentSize = 0;
    }

    currentChunk.push(file);
    currentSize += fileSize;
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  return chunks;
}

function formatFileList(files) {
  const visibleFiles = files.slice(0, MAX_LISTED_FILES);
  const remaining = files.length - visibleFiles.length;
  const list = visibleFiles.map(file => `\`${file}\``).join(', ');
  return remaining > 0 ? `${list}, and ${remaining} more` : list;
}

function buildCoverageWarning({ excludedFiles = [], patchlessFiles = [], skippedFiles = [], truncatedFiles = [] }) {
  const details = [];
  if (excludedFiles.length > 0) {
    details.push(`excluded by pattern: ${formatFileList(excludedFiles)}`);
  }
  if (patchlessFiles.length > 0) {
    details.push(`no patch returned by GitHub: ${formatFileList(patchlessFiles)}`);
  }
  if (skippedFiles.length > 0) {
    details.push(`over the diff budget: ${formatFileList(skippedFiles)}`);
  }
  if (truncatedFiles.length > 0) {
    details.push(`truncated to the configured per-request limit: ${formatFileList(truncatedFiles)}`);
  }
  if (details.length === 0) {
    return '';
  }
  return [
    '> [!NOTE]',
    '> Review coverage was limited for some files:',
    ...details.map(detail => `> - ${detail}`),
  ].join('\n');
}

function buildCommentBody(reviewerName, review, reviewState = null) {
  const safeReviewerName = String(reviewerName || 'Z.ai Code Review').slice(0, 200);
  const prefix = `## ${safeReviewerName}\n\n`;
  const stateMarker = buildReviewStateMarker(reviewState);
  const suffix = `\n\n${stateMarker ? `${stateMarker}\n` : ''}${COMMENT_MARKER}`;
  const body = `${prefix}${review}${suffix}`;
  if (body.length <= MAX_COMMENT_SIZE) {
    return body;
  }

  const truncationNotice = [
    '> [!WARNING]',
    '> Review output was truncated and shown as plain text to fit GitHub\'s comment size limit.',
  ].join('\n');
  const prePrefix = '\n\n<pre>';
  const preSuffix = '</pre>';
  const fixedSize = prefix.length + truncationNotice.length + prePrefix.length
    + preSuffix.length + suffix.length;
  let low = 0;
  let high = Math.min(review.length, MAX_COMMENT_SIZE - fixedSize);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const escapedLength = escapeHtml(review.slice(0, middle)).length;
    if (fixedSize + escapedLength <= MAX_COMMENT_SIZE) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  const escapedReview = escapeHtml(review.slice(0, low));

  return `${prefix}${truncationNotice}${prePrefix}${escapedReview}${preSuffix}${suffix}`;
}

function escapeHtml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildChunkPrompt(files, chunkIndex, totalChunks) {
  const diffs = files
    .filter(f => f.patch)
    .map(f => `### ${f.filename} (${f.status})\n\`\`\`diff\n${f.patch}\n\`\`\``)
    .join('\n\n');

  let prompt = 'Please review the following pull request changes and provide concise, constructive feedback. Focus on bugs, logic errors, security issues, and meaningful improvements. Skip trivial style comments.\n\n';

  if (totalChunks > 1) {
    prompt += `[This is part ${chunkIndex + 1} of ${totalChunks} in a large code review. Focus on the changes in this section only.]\n\n`;
  }

  prompt += diffs;

  return prompt;
}

function formatApiRequestLabel({ chunkIndex, totalChunks, fileCount, truncatedFileCount, patchChars, promptChars }) {
  const parts = [
    `chunk ${chunkIndex + 1}/${totalChunks}`,
    `${fileCount} file(s)`,
  ];

  if (truncatedFileCount > 0) {
    parts.push(`${truncatedFileCount} truncated file(s)`);
  }

  parts.push(`${patchChars} patch chars`);
  parts.push(`${promptChars} prompt chars`);

  return parts.join(', ');
}

function buildChunkFailureWarning(failedChunks, totalChunks) {
  if (!Array.isArray(failedChunks) || failedChunks.length === 0) {
    return '';
  }

  const chunkList = failedChunks.map(chunk => chunk.index + 1).join(', ');
  return [
    '> [!CAUTION]',
    `> Review incomplete: ${failedChunks.length} of ${totalChunks} chunk(s) failed during AI review.`,
    `> Chunks ${chunkList} failed and were omitted from the merged results. See the workflow logs for details.`,
  ].join('\n');
}

function formatChunkMergeSummary(successfulChunks, totalChunks) {
  const failedChunks = Math.max(totalChunks - successfulChunks, 0);
  if (failedChunks === 0) {
    return `Combined ${successfulChunks} successful review chunk(s) into single comment.`;
  }

  return `Combined ${successfulChunks} successful review chunk(s) into single comment. ${failedChunks} chunk(s) failed.`;
}

function buildCombinedReview(reviews, totalChunks, actionableCount, coverageWarning = '') {
  const failedChunks = reviews
    .filter(review => !review.success)
    .map(review => ({ index: review.index, error: review.error || review.review || 'Unknown error' }));
  let allOutsideDiffComments = [];
  let rawCombinedReview = '';

  if (totalChunks > 1) {
    for (const review of reviews) {
      if (!review.success) {
        continue;
      }

      const separated = ConversationalFeedback.separateOutsideDiffComments(review.rawReview);
      allOutsideDiffComments.push(...separated.outsideDiffComments);
      rawCombinedReview += (review.summaryReview || review.rawReview || '') + '\n\n';
    }
  } else if (reviews[0]?.success) {
    const separated = ConversationalFeedback.separateOutsideDiffComments(reviews[0].rawReview);
    allOutsideDiffComments.push(...separated.outsideDiffComments);
    rawCombinedReview = reviews[0].summaryReview || reviews[0].rawReview || '';
  } else {
    rawCombinedReview = reviews[0]?.review || '';
  }

  const hasCriticalOutsideDiff = allOutsideDiffComments.some(comment => {
    const content = comment.content?.join('\n') || '';
    return /\b(critical|blocker)\b/i.test(content);
  });
  const formattedReview = ConversationalFeedback.formatReview(rawCombinedReview, {
    actionableCount,
    hasCriticalOutsideDiff,
    outsideDiffComments: allOutsideDiffComments,
  });
  const failureWarning = buildChunkFailureWarning(failedChunks, totalChunks);

  return [coverageWarning, failureWarning, formattedReview].filter(Boolean).join('\n\n').trim();
}

function decorateChunkReview(rawReview, chunkFiles, scopeMode, customPatterns) {
  const review = ConversationalFeedback.postProcess(rawReview);
  const chunkSecurityFiles = scopeMode === 'full'
    ? chunkFiles
    : chunkFiles.filter(file => file.reviewScope === 'delta');
  const chunkFindings = SecurityCheck.checkSecurity(chunkSecurityFiles, customPatterns);
  const securityReview = formatSecurityFindingsForReview(chunkFindings);
  const summaryReview = securityReview ? `${securityReview}\n\n${rawReview}` : rawReview;
  let decoratedReview = review;
  if (chunkFindings.length > 0) {
    const secHeader = '#### Security Findings (static analysis)\n';
    const secList = chunkFindings.map(f => `- [${f.severity}] ${f.path}:${f.line} - ${f.message}`).join('\n');
    decoratedReview = `${secHeader}${secList}\n\n${review}`;
  }
  return { summaryReview, review: decoratedReview, findings: chunkFindings };
}

function buildModelRoutingNotice({ deepModel, fallbackModel, reviews }) {
  const counts = { deep: 0, escalated: 0, fallback: 0, failed: 0 };
  // Fast and degraded chunks can be served by more than one provider, so
  // they are credited to the model that actually answered.
  const servedModels = { fast: new Map(), degraded: new Map() };
  let warnedMissingModel = false;
  for (const review of reviews) {
    if (!review.success) {
      counts.failed++;
    } else if (review.tier === 'fast' || review.tier === 'degraded') {
      const tierCounts = servedModels[review.tier];
      const model = review.model || 'unknown model';
      if (!review.model && !warnedMissingModel) {
        warnedMissingModel = true;
        core?.warning(`Successful ${review.tier} review is missing 'model'; routing notice will show 'unknown model'`);
      }
      tierCounts.set(model, (tierCounts.get(model) || 0) + 1);
    } else if (Object.hasOwn(counts, review.tier)) {
      counts[review.tier]++;
    }
  }

  const parts = [];
  if (counts.deep > 0) parts.push(`${counts.deep} deep (${deepModel})`);
  for (const [model, count] of servedModels.fast) {
    parts.push(`${count} fast (${model})`);
  }
  if (counts.escalated > 0) parts.push(`${counts.escalated} escalated to ${deepModel} after security signals`);
  for (const [model, count] of servedModels.degraded) {
    parts.push(`${count} fell back to ${model} after rate limiting`);
  }
  if (counts.fallback > 0) parts.push(`${counts.fallback} reviewed by fallback ${fallbackModel} after the primary providers failed`);
  if (counts.failed > 0) parts.push(`${counts.failed} failed`);
  if (parts.length === 0) return '';
  return `> [!NOTE]\n> Model routing: ${parts.join(', ')}.`;
}

function extractActionableSuggestions(reviews) {
  const suggestions = [];
  const seen = new Set();

  for (const review of reviews) {
    const content = review.rawReview || '';
    const matches = Array.from(content.matchAll(/\[\[suggestion:(.+?)\]\]/gs));

    for (const match of matches) {
      const parts = match[1].split(':');
      if (parts.length < 6 || parts[0] !== 'path' || parts[2] !== 'line') {
        continue;
      }

      const line = Number(parts[3]);
      const body = parts[4]?.trim();
      const suggestion = parts.slice(5).join(':').trim();
      const path = parts[1]?.trim();

      if (!path || !Number.isInteger(line) || line < 1 || !body || !suggestion) {
        continue;
      }

      // Deduplicate by file:line:body combination
      const id = `${path}:${line}:${body}`;

      if (seen.has(id)) {
        continue;
      }

      seen.add(id);
      suggestions.push({
        id,
        path,
        line,
        side: 'RIGHT',
        body,
        suggestion,
      });
    }
  }

  return suggestions;
}

function formatSecurityFindingsForReview(findings) {
  if (!Array.isArray(findings) || findings.length === 0) {
    return '';
  }

  return findings.map(finding => {
    const severity = mapSecuritySeverityToReviewSeverity(finding.severity);
    const location = `${finding.path}:${finding.line}`;
    return [
      `## [${severity}] ${location} - ${finding.message}`,
      `**Problem:** ${finding.message}`,
      '**Impact:** Security-sensitive code was added in this diff and should be reviewed carefully.',
    ].join('\n');
  }).join('\n\n');
}

function mapSecuritySeverityToReviewSeverity(severity) {
  switch ((severity || '').toLowerCase()) {
  case 'high':
    return 'CRITICAL';
  case 'medium':
    return 'MAJOR';
  case 'low':
    return 'MINOR';
  default:
    return 'INFO';
  }
}

function supportsReasoningEffort(model) {
  // Pinned to the families verified to advertise reasoning_effort: GLM 5.2/5.3
  // and StepFun's step-3/step-5 chat models. step-1/step-2 predate the
  // parameter, and the digit run must end at the name's end or a dash so
  // vision/omni families like step-1v-* and step-1o-* stay excluded
  // alongside stepaudio-*.
  return /^(?:glm-5\.(?:2|3)(?:$|-)|step-(?:3|5)(?:$|-))/i.test(model || '');
}

function buildZaiRequestBody(model, systemPrompt, prompt, apiOptions = {}) {
  const reasoningEffort = apiOptions.reasoningEffort || DEFAULT_REASONING_EFFORT;
  const maxOutputTokens = apiOptions.maxOutputTokens || DEFAULT_MAX_OUTPUT_TOKENS;
  const body = {
    model,
    messages: [
      {
        role: 'system',
        content: systemPrompt,
      },
      {
        role: 'user',
        content: prompt,
      },
    ],
    stream: apiOptions.stream !== false,
    max_tokens: maxOutputTokens,
  };

  if (supportsReasoningEffort(model)) {
    body.reasoning_effort = reasoningEffort;
  }

  return body;
}

function parseSseEventData(event) {
  const payload = event
    .split(/\r?\n/)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trimStart())
    .join('\n');

  if (!payload) {
    return { content: '', reasoningContent: '', finishReason: '', done: false };
  }
  if (payload.trim() === '[DONE]') {
    return { content: '', reasoningContent: '', finishReason: '', done: true };
  }

  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch (err) {
    throw new Error(`${ERR_PREFIX}Invalid streaming response.`);
  }

  if (parsed.error) {
    throw new Error(`${ERR_PREFIX}Streaming request failed.`);
  }

  const choice = parsed.choices?.[0];
  return {
    content: choice?.delta?.content || '',
    reasoningContent: choice?.delta?.reasoning_content || '',
    finishReason: choice?.finish_reason || '',
    usage: parsed.usage,
    done: false,
  };
}

function getStreamCompletionError({ sawDone, finishReason, content, completionSummary }) {
  if (!sawDone) {
    const error = new Error(`${ERR_PREFIX}Streaming response ended before completion.`);
    error.code = 'ZAI_STREAM_INCOMPLETE';
    return error;
  }
  if (finishReason === 'length') {
    const error = new Error(
      `${ERR_PREFIX}Output token limit reached before the review completed (${completionSummary}).`
    );
    error.code = 'ZAI_OUTPUT_LIMIT';
    return error;
  }
  if (!content) {
    return new Error(`${ERR_PREFIX}Empty response body (${completionSummary}).`);
  }
  return null;
}

// Errors name the API that failed: apiOptions.errorPrefix replaces the Z.ai
// prefix for fallback requests, so logs and the PR comment attribute them.
function callZaiApi(apiKey, model, systemPrompt, prompt, apiOptions = {}) {
  const request = sendChatCompletion(apiKey, model, systemPrompt, prompt, apiOptions);
  const prefix = apiOptions.errorPrefix;
  if (!prefix) {
    return request;
  }
  return request.catch(error => {
    if (error?.message?.startsWith(ERR_PREFIX)) {
      error.message = `${prefix}${error.message.slice(ERR_PREFIX.length)}`;
    }
    throw error;
  });
}

function sendChatCompletion(apiKey, model, systemPrompt, prompt, apiOptions = {}) {
  return new Promise((resolve, reject) => {
    const requestStartedAt = Date.now();
    const requestTimeoutMs = apiOptions.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS;
    const requestBody = buildZaiRequestBody(model, systemPrompt, prompt, apiOptions);
    const body = JSON.stringify(requestBody);
    const url = new URL(apiOptions.endpoint || ZAI_API_URL);
    const options = {
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      headers: {
        'Accept': requestBody.stream ? 'text/event-stream' : 'application/json',
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'Content-Length': Buffer.byteLength(body),
      },
    };

    const req = https.request(options, res => {
      const successful = res.statusCode >= 200 && res.statusCode < 300;
      const streaming = successful && /text\/event-stream/i.test(res.headers['content-type'] || '');
      let data = '';
      let streamedContent = '';
      let sawDone = false;
      let finishReason = '';
      let usage;
      let reasoningChars = 0;
      let firstTokenAt;
      const requestId = res.headers['x-request-id'] || res.headers['x-zai-request-id'] || '';

      res.on('data', chunk => {
        data += chunk.toString('utf8');
        if (data.length > MAX_RESPONSE_SIZE) {
          req.destroy(new Error(`${ERR_PREFIX}Response exceeded size limit.`));
          return;
        }

        if (!streaming) {
          return;
        }

        let boundary;
        while ((boundary = data.search(/\r?\n\r?\n/)) !== -1) {
          const event = data.slice(0, boundary);
          const separator = data.slice(boundary).match(/^\r?\n\r?\n/)[0];
          data = data.slice(boundary + separator.length);
          let parsed;
          try {
            parsed = parseSseEventData(event);
          } catch (err) {
            req.destroy(err);
            return;
          }
          streamedContent += parsed.content;
          reasoningChars += (parsed.reasoningContent || '').length;
          sawDone ||= parsed.done;
          finishReason = parsed.finishReason || finishReason;
          usage = parsed.usage || usage;
          if (!firstTokenAt && (parsed.content || parsed.reasoningContent)) {
            firstTokenAt = Date.now();
          }
          if (streamedContent.length > MAX_RESPONSE_SIZE) {
            req.destroy(new Error(`${ERR_PREFIX}Response exceeded size limit.`));
            return;
          }
        }
      });

      res.on('end', () => {
        if (!successful) {
          const error = new Error(`${ERR_PREFIX}HTTP ${res.statusCode}.`);
          error.statusCode = res.statusCode;
          error.retryAfterMs = parseRetryAfter(res.headers['retry-after']);
          reject(error);
          return;
        }

        if (streaming) {
          const requestIdLabel = requestId ? `, request ${requestId}` : '';
          const firstTokenLabel = firstTokenAt
            ? `, first token in ${firstTokenAt - requestStartedAt}ms`
            : '';
          const usageLabel = usage?.total_tokens ? `, ${usage.total_tokens} total tokens` : '';
          const finishLabel = finishReason ? `, finish ${finishReason}` : ', finish unknown';
          const completionSummary = `in ${Date.now() - requestStartedAt}ms${firstTokenLabel}, ${reasoningChars} reasoning chars, ${streamedContent.length} review chars${finishLabel}${usageLabel}${requestIdLabel}`;
          const completionError = getStreamCompletionError({
            sawDone,
            finishReason,
            content: streamedContent,
            completionSummary,
          });
          if (completionError) {
            reject(completionError);
            return;
          }
          core?.info(`Z.ai stream completed ${completionSummary}.`);
          resolve(streamedContent);
          return;
        }

        let parsed;
        try {
          parsed = JSON.parse(data);
        } catch (err) {
          reject(new Error(`${ERR_PREFIX}Invalid JSON response.`));
          return;
        }
        if (parsed.error) {
          reject(new Error(`${ERR_PREFIX}Request failed.`));
          return;
        }
        const choice = parsed.choices?.[0];
        if (choice?.finish_reason === 'length') {
          const error = new Error(`${ERR_PREFIX}Output token limit reached before the review completed.`);
          error.code = 'ZAI_OUTPUT_LIMIT';
          reject(error);
          return;
        }
        const content = choice?.message?.content;
        if (!content) {
          reject(new Error(`${ERR_PREFIX}Empty response body.`));
        } else {
          core?.info(
            `Z.ai JSON completed in ${Date.now() - requestStartedAt}ms, `
              + `${content.length} review chars, finish ${choice.finish_reason || 'unknown'}.`
          );
          resolve(content);
        }
      });
      res.on('aborted', () => {
        const error = new Error(`${ERR_PREFIX}Streaming response was aborted.`);
        error.code = 'ZAI_STREAM_INCOMPLETE';
        reject(error);
      });
      res.on('error', reject);
    });

    req.on('error', reject);
    req.setTimeout(requestTimeoutMs, () => {
      const error = new Error(`${ERR_PREFIX}Request timed out after ${Math.round(requestTimeoutMs / 1000)} seconds of inactivity.`);
      error.code = 'ZAI_REQUEST_TIMEOUT';
      req.destroy(error);
    });
    req.write(body);
    req.end();
  });
}

function parseRetryAfter(value) {
  if (!value) {
    return 0;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? 0 : Math.max(0, timestamp - Date.now());
}

function isRetryableError(error) {
  if (!error?.statusCode) {
    return true;
  }
  return error.statusCode === 408
    || error.statusCode === 429
    || error.statusCode === 529
    || error.statusCode >= 500;
}

function isRequestTimeoutError(error) {
  return error?.code === 'ZAI_REQUEST_TIMEOUT';
}

function isOutputLimitError(error) {
  return error?.code === 'ZAI_OUTPUT_LIMIT';
}

function calculateRetryDelay(error, attempt, random = Math.random) {
  const exponentialDelay = RETRY_CONFIG.baseDelayMs * Math.pow(3, attempt);
  const requestedDelay = Math.max(exponentialDelay, error?.retryAfterMs || 0);
  const jitter = requestedDelay * RETRY_CONFIG.jitterRatio * random();
  return Math.min(Math.round(requestedDelay + jitter), RETRY_CONFIG.maxDelayMs);
}

async function callZaiApiWithRetry(
  apiKey,
  model,
  systemPrompt,
  prompt,
  requestLabel = 'request',
  apiOptions = {},
  retryOptions = {}
) {
  let lastError;
  const maxAttempts = retryOptions.maxAttempts || RETRY_CONFIG.maxRetries;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const attemptStartedAt = Date.now();
    try {
      return await callZaiApi(apiKey, model, systemPrompt, prompt, apiOptions);
    } catch (err) {
      lastError = err;
      const elapsedMs = Date.now() - attemptStartedAt;
      core?.info(
        `API call failed for ${requestLabel} (attempt ${attempt + 1}/${maxAttempts}) after ${elapsedMs}ms: ${err.message}`
      );

      if (!isRetryableError(err)) {
        throw err;
      }

      if (attempt < maxAttempts - 1) {
        const delayMs = calculateRetryDelay(err, attempt);
        core?.info(`Retrying ${requestLabel} in ${delayMs}ms...`);
        await new Promise(r => setTimeout(r, delayMs));
      }
    }
  }

  throw lastError;
}

async function retryAfterInitialFailure({
  initialError,
  apiKey,
  model,
  systemPrompt,
  prompt,
  requestLabel,
  apiOptions,
}) {
  let lastError = initialError;

  for (let attempt = 1; attempt < RETRY_CONFIG.maxRetries; attempt++) {
    const delayMs = calculateRetryDelay(lastError, attempt - 1);
    core?.info(`Retrying ${requestLabel} in ${delayMs}ms...`);
    await new Promise(r => setTimeout(r, delayMs));
    const attemptStartedAt = Date.now();
    try {
      return await callZaiApi(apiKey, model, systemPrompt, prompt, apiOptions);
    } catch (err) {
      lastError = err;
      const elapsedMs = Date.now() - attemptStartedAt;
      core?.info(
        `API call failed for ${requestLabel} (attempt ${attempt + 1}/${RETRY_CONFIG.maxRetries}) after ${elapsedMs}ms: ${err.message}`
      );
      if (!isRetryableError(err)) {
        throw err;
      }
    }
  }

  throw lastError;
}

function canLowerReasoningEffort(model, apiOptions = {}) {
  const effort = apiOptions.reasoningEffort || DEFAULT_REASONING_EFFORT;
  return supportsReasoningEffort(model) && effort !== LOW_REASONING_EFFORT;
}

function buildRequestLabel(files, chunkIndex, totalChunks) {
  return formatApiRequestLabel({
    chunkIndex,
    totalChunks,
    fileCount: files.length,
    truncatedFileCount: 0,
    patchChars: files.reduce((total, file) => total + (file.patch?.length || 0), 0),
    promptChars: ConversationalFeedback.buildPrompt(files, chunkIndex, totalChunks).length,
  });
}

async function reviewChunkWithAdaptiveSplit({
  apiKey,
  model,
  systemPrompt,
  files,
  chunkIndex,
  totalChunks,
  maxChunkSize,
  apiOptions,
  fallbackPath = '',
}) {
  const prompt = ConversationalFeedback.buildPrompt(files, chunkIndex, totalChunks);
  const baseRequestLabel = buildRequestLabel(files, chunkIndex, totalChunks);
  const requestLabel = fallbackPath
    ? `${baseRequestLabel}, fallback ${fallbackPath}`
    : baseRequestLabel;

  try {
    return await callZaiApiWithRetry(
      apiKey,
      model,
      systemPrompt,
      prompt,
      requestLabel,
      apiOptions,
      { maxAttempts: 1 }
    );
  } catch (err) {
    // A section that ends on the output limit has usually spent the whole
    // budget reasoning, not reviewing: smaller sections of dense code do the
    // same and cost a full request each. Step the effort down once first.
    if (isOutputLimitError(err) && canLowerReasoningEffort(model, apiOptions)) {
      core?.warning(
        `${requestLabel} reached the output token limit; retrying once with ${LOW_REASONING_EFFORT} reasoning effort.`
      );
      return reviewChunkWithAdaptiveSplit({
        apiKey,
        model,
        systemPrompt,
        files,
        chunkIndex,
        totalChunks,
        maxChunkSize,
        apiOptions: { ...apiOptions, reasoningEffort: LOW_REASONING_EFFORT },
        fallbackPath,
      });
    }

    if (isRequestTimeoutError(err) || isOutputLimitError(err)) {
      const fallbackSize = Math.max(
        MIN_FALLBACK_CHUNK_SIZE,
        Math.floor(maxChunkSize / 2)
      );
      const fallbackChunks = splitIntoChunks(files, fallbackSize);

      if (fallbackChunks.length > 1) {
        const reason = isOutputLimitError(err) ? 'reached the output token limit' : 'timed out';
        core?.warning(
          `${requestLabel} ${reason}; retrying as ${fallbackChunks.length} smaller section(s) of at most ${fallbackSize} patch characters.`
        );
        const fallbackReviews = [];
        for (let index = 0; index < fallbackChunks.length; index++) {
          const childPath = fallbackPath
            ? `${fallbackPath}.${index + 1}/${fallbackChunks.length}`
            : `${index + 1}/${fallbackChunks.length}`;
          fallbackReviews.push(await reviewChunkWithAdaptiveSplit({
            apiKey,
            model,
            systemPrompt,
            files: fallbackChunks[index],
            chunkIndex,
            totalChunks,
            maxChunkSize: fallbackSize,
            apiOptions,
            fallbackPath: childPath,
          }));
        }
        return fallbackReviews.join('\n\n');
      }
    }

    if (!isRetryableError(err)) {
      throw err;
    }

    return retryAfterInitialFailure({
      initialError: err,
      apiKey,
      model,
      systemPrompt,
      prompt,
      requestLabel,
      apiOptions,
    });
  }
}

const FALLBACK_TIER = 'fallback';
const FALLBACK_ERR_PREFIX = 'Fallback API: ';
const FAST_ERR_PREFIX = 'Fast API: ';
// While a rate-limited fast provider sits in the demoted backstop slot, this
// many fast chunks pass before one full-strength probe tries it as primary
// again — without it a single transient 429 would demote the provider for
// the rest of the run whenever the Z.ai fast model keeps answering.
const FAST_REPROBE_EVERY = 3;
// De-dupes misconfigured deputy/backstop warnings per problem kind — without
// it each would fire once per chunk for the rest of the run.
const warnedDeputyKinds = new Set();

// Optional OpenAI-compatible providers validate identically: a key, an https
// chat completions URL, and a model. A missing key disables silently (the
// provider is opt-in per repository), anything else incomplete disables with
// a warning rather than failing the review.
function parseOpenAiProvider({ apiKey, apiUrl, model, inputNames }) {
  const key = (apiKey || '').trim();
  if (!key) {
    return null;
  }

  const providerModel = (model || '').trim();
  let url;
  try {
    url = new URL((apiUrl || '').trim());
  } catch {
    url = null;
  }
  const problems = [];
  if (url?.protocol !== 'https:') problems.push(`${inputNames.url} must be an https URL`);
  if (url && (url.username || url.password)) problems.push(`${inputNames.url} must not embed credentials`);
  if (!providerModel) problems.push(`${inputNames.model} is empty`);
  if (problems.length > 0) {
    core?.warning(`${inputNames.key} is set, but ${problems.join(' and ')}; the ${inputNames.label} is disabled.`);
    return null;
  }
  return { apiKey: key, apiUrl: url.toString(), model: providerModel };
}

function parsePrimaryApiUrl(value) {
  const configured = (value || '').trim();
  if (!configured) return undefined;
  let url;
  try {
    url = new URL(configured);
  } catch {
    throw new Error('ZAI_API_URL must be an https URL without username/password credentials or a fragment.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash)
    throw new Error('ZAI_API_URL must be an https URL without username/password credentials or a fragment.');
  return url.toString();
}

// Reviews the chunks Z.ai cannot.
function parseFallbackProvider({ apiKey, apiUrl, model }) {
  return parseOpenAiProvider({
    apiKey,
    apiUrl,
    model,
    inputNames: {
      key: 'FALLBACK_API_KEY',
      url: 'FALLBACK_API_URL',
      model: 'FALLBACK_MODEL',
      label: 'fallback',
    },
  });
}

// A dedicated provider for the fast tier: first-pass reviews then happen on
// its own quota instead of the Z.ai plan, and the rate-limit degrade target
// moves to a provider a Z.ai 429 does not reach.
function parseFastProvider({ apiKey, apiUrl, model }) {
  return parseOpenAiProvider({
    apiKey,
    apiUrl,
    model,
    inputNames: {
      key: 'FAST_API_KEY',
      url: 'FAST_API_URL',
      model: 'FAST_MODEL',
      label: 'fast provider',
    },
  });
}

// Reviews one chunk, trying its routed model first, then the attempts the
// caller chained onto primary: degrade (a rate-limited deep chunk's fast-tier
// deputy), secondary (the same-tier backstop on the other provider when the
// fast tier has its own), then the fallback provider. With skipPrimary (Z.ai
// was rate-limited earlier in this run and the fallback answered) the
// fallback goes first and the primary attempts are the backstop.
// Returns { result } or { error }, plus whether Z.ai answered 429.
async function reviewChunkWithFallbacks({
  chunk,
  primary,
  fallback = null,
  skipPrimary = false,
  label,
  reviewChunk = reviewOneChunk,
}) {
  const primaryAttempts = [
    {
      model: primary.model,
      tier: primary.tier,
      provider: primary.provider || 'zai',
      apiKey: primary.apiKey,
      apiOptions: primary.apiOptions,
    },
  ];
  // A deputy on a provider other than the primary's must carry its own
  // credentials (and its own endpoint when it isn't Z.ai, whose endpoint is
  // implicit) — otherwise the primary key would be sent to a foreign API. A
  // partially configured one is skipped rather than leaking the key.
  const primaryProvider = primary.provider || 'zai';
  const warnDeputyOnce = (kind, message) => {
    if (!warnedDeputyKinds.has(kind)) {
      warnedDeputyKinds.add(kind);
      core?.warning(message);
    }
  };
  const withProviderDefaults = attempt => {
    const { apiKey, apiOptions, apiUrl, provider: attemptProvider, ...rest } = attempt;
    // Factory-shaped deputies may carry apiUrl; normalize it into options.
    const attemptOptions = apiUrl && !apiOptions?.endpoint
      ? { ...apiOptions, endpoint: apiUrl }
      : apiOptions;
    // A deputy with its own credentials but no provider tag can't be
    // classified — guessing 'zai' would misroute its 429s into the Z.ai latch.
    if (!attemptProvider && (apiKey || attemptOptions?.endpoint)) {
      warnDeputyOnce('untagged-credentials', `${label}: ignoring deputy with its own credentials but no provider tag`);
      return null;
    }
    const provider = attemptProvider || 'zai';
    if (provider !== primaryProvider
        && (!apiKey || (provider !== 'zai' && !attemptOptions?.endpoint))) {
      warnDeputyOnce('missing-credentials', `${label}: ignoring ${provider} attempt without its own apiKey${provider === 'zai' ? '' : ' and endpoint'}`);
      return null;
    }
    // Cross-provider attempts inherit only provider-agnostic options (output
    // size, reasoning effort, timeout) — endpoint, errorPrefix, and anything
    // provider-bound never cross the boundary.
    const inherited = provider === primaryProvider
      ? { ...primary.apiOptions }
      : {
        reasoningEffort: primary.apiOptions?.reasoningEffort,
        maxOutputTokens: primary.apiOptions?.maxOutputTokens,
        requestTimeoutMs: primary.apiOptions?.requestTimeoutMs,
      };
    return {
      apiKey: apiKey || primary.apiKey,
      apiOptions: { ...inherited, ...attemptOptions },
      provider,
      ...rest,
    };
  };
  if (primary.degrade) {
    const deputy = withProviderDefaults({ ...primary.degrade, tier: 'degraded', afterRateLimitOnly: true });
    if (deputy) primaryAttempts.push(deputy);
  }
  if (primary.secondary) {
    const backstop = withProviderDefaults({ ...primary.secondary, tier: primary.tier });
    if (backstop) primaryAttempts.push(backstop);
  }
  const fallbackAttempts = fallback
    ? [{
      model: fallback.model,
      tier: FALLBACK_TIER,
      provider: 'fallback',
      apiKey: fallback.apiKey,
      apiOptions: {
        ...primary.apiOptions,
        endpoint: fallback.apiUrl,
        errorPrefix: FALLBACK_ERR_PREFIX,
        stream: true,
      },
    }]
    : [];
  // While Z.ai is rate-limited, a deputy on another provider is promoted
  // ahead of the outage fallback instead of staying behind its 429 gate —
  // otherwise the fallback preempts it for the rest of the run. A deputy on
  // Z.ai itself keeps the old order: it shares the rate-limited plan, so the
  // fallback is still the likelier answer.
  const degradeAttempt = primaryAttempts.find(attempt => attempt.afterRateLimitOnly);
  const promotableDegrade = degradeAttempt && (degradeAttempt.provider ?? 'zai') !== 'zai';
  const attempts = skipPrimary && fallback
    ? promotableDegrade
      ? [
        { ...degradeAttempt, afterRateLimitOnly: false },
        ...fallbackAttempts,
        ...primaryAttempts.filter(attempt => !attempt.afterRateLimitOnly),
      ]
      : [...fallbackAttempts, ...primaryAttempts]
    : [...primaryAttempts, ...fallbackAttempts];

  const errors = [];
  let lastError = null;
  let primaryRateLimited = false;
  let fastRateLimited = false;
  for (const attempt of attempts) {
    if (attempt.afterRateLimitOnly && lastError?.statusCode !== 429) {
      continue;
    }
    if (lastError) {
      core?.warning(`${label}: retrying on ${attempt.model} after ${lastError.message}`);
    }

    try {
      const result = await reviewChunk({
        ...chunk,
        apiKey: attempt.apiKey,
        model: attempt.model,
        apiOptions: attempt.apiOptions,
      });
      result.tier = attempt.tier;
      result.provider = attempt.provider;
      result.model = attempt.model;
      return { result, primaryRateLimited, fastRateLimited };
    } catch (err) {
      lastError = err;
      errors.push(`${attempt.model}: ${err.message}`);
      if ((attempt.provider ?? 'zai') === 'zai' && err?.statusCode === 429) {
        primaryRateLimited = true;
      }
      if (attempt.provider === 'fast' && err?.statusCode === 429) {
        fastRateLimited = true;
      }
    }
  }
  return { error: errors.join('; '), primaryRateLimited, fastRateLimited };
}

// Advances the "Z.ai is rate-limited" latch after a chunk outcome. It only
// exists while an outage fallback is configured (without one there is nothing
// to reorder toward). A Z.ai answer anywhere, including as a backstop, ends
// the window. A chunk served by a deputy on another provider clears it too:
// it neither proves Z.ai is back nor should keep degrade-first order latched,
// so the next deep chunk re-probes Z.ai. A chunk the fallback had to serve
// keeps it — then the promoted deputy order still beats the fallback.
function nextPrimaryUnavailable({ outcome, fallback, wasUnavailable }) {
  if (!fallback) {
    return false;
  }
  if (!outcome.result) {
    return wasUnavailable || outcome.primaryRateLimited;
  }
  const zaiAnswered = (outcome.result.provider ?? 'zai') === 'zai';
  const answeredOffZai = (outcome.result.provider ?? 'zai') !== 'zai' && outcome.result.tier !== FALLBACK_TIER;
  return !zaiAnswered && !answeredOffZai && (wasUnavailable || outcome.primaryRateLimited);
}

// The matching latch for a dedicated fast provider. It engages on the
// provider's own 429s and releases the next time that provider answers —
// under the demoted layout its backstop slot doubles as the recovery probe.
function nextFastUnavailable({ outcome, wasUnavailable }) {
  if (outcome.result?.provider === 'fast') {
    return false;
  }
  return wasUnavailable || !!outcome.fastRateLimited;
}

async function reviewOneChunk({
  apiKey,
  model,
  systemPrompt,
  chunkFiles,
  chunkIndex,
  totalChunks,
  maxChunkSize,
  apiOptions,
  scopeMode,
  customPatterns,
}) {
  const rawReview = await reviewChunkWithAdaptiveSplit({
    apiKey,
    model,
    systemPrompt,
    files: chunkFiles,
    chunkIndex,
    totalChunks,
    maxChunkSize,
    apiOptions,
  });
  const decorated = decorateChunkReview(rawReview, chunkFiles, scopeMode, customPatterns);
  return {
    index: chunkIndex,
    rawReview,
    summaryReview: decorated.summaryReview,
    review: decorated.review,
    success: true,
    model,
  };
}

function parseBoundedInteger(value, fallback, minimum, maximum, inputName) {
  const parsed = Number.parseInt(value, 10);
  if (Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum) {
    return parsed;
  }
  if (value) {
    core?.warning(`${inputName} must be between ${minimum} and ${maximum}; using ${fallback}.`);
  }
  return fallback;
}

function normalizeReasoningEffort(value) {
  const normalized = (value || DEFAULT_REASONING_EFFORT).toLowerCase();
  if (['low', 'high', 'max'].includes(normalized)) {
    return normalized;
  }
  core?.warning(`ZAI_REASONING_EFFORT must be low, high, or max; using ${DEFAULT_REASONING_EFFORT}.`);
  return DEFAULT_REASONING_EFFORT;
}

async function determineReviewScope({
  octokit,
  owner,
  repo,
  requestedMode,
  previousState,
  headSha,
  fullFiles,
  auditChars,
}) {
  const fullScope = reason => ({
    files: fullFiles.map(file => ({ ...file, reviewScope: 'full' })),
    actualMode: 'full',
    requestedMode,
    reason,
    previousSha: previousState?.lastReviewedSha || '',
    headSha,
    deltaFileCount: fullFiles.length,
    auditFileCount: 0,
    nextAuditCursor: previousState?.auditCursor || 0,
  });

  if (requestedMode === 'full') return fullScope('');
  if (!previousState?.lastReviewedSha) {
    return fullScope(` ${requestedMode} mode is bootstrapping without prior completed state.`);
  }
  if (!headSha) {
    return fullScope(' The pull request head SHA is unavailable.');
  }

  const comparison = await getIncrementalFiles(
    octokit,
    owner,
    repo,
    previousState.lastReviewedSha,
    headSha
  );
  if (!comparison.safe) {
    return fullScope(` Full review fallback: ${comparison.reason}.`);
  }

  const fullMetadata = new Map(fullFiles.map(file => [file.filename, file]));
  const deltaFiles = comparison.files.map(file => ({
    ...(fullMetadata.get(file.filename) || {}),
    ...file,
    reviewScope: 'delta',
  }));
  if (requestedMode === 'incremental') {
    return {
      files: deltaFiles,
      actualMode: 'incremental',
      requestedMode,
      reason: '',
      previousSha: previousState.lastReviewedSha,
      headSha,
      deltaFileCount: deltaFiles.length,
      auditFileCount: 0,
      nextAuditCursor: previousState.auditCursor,
    };
  }

  const audit = selectRotatingAuditFiles(
    fullFiles,
    deltaFiles,
    auditChars,
    previousState.auditCursor
  );
  return {
    files: [...deltaFiles, ...audit.files],
    actualMode: 'hybrid',
    requestedMode,
    reason: '',
    previousSha: previousState.lastReviewedSha,
    headSha,
    deltaFileCount: deltaFiles.length,
    auditFileCount: audit.files.length,
    nextAuditCursor: audit.nextCursor,
  };
}

function buildNextReviewState(previousState, scope, headSha) {
  return {
    version: 1,
    lastReviewedSha: headSha,
    lastFullReviewSha: scope.actualMode === 'full'
      ? headSha
      : previousState?.lastFullReviewSha || '',
    auditCursor: scope.nextAuditCursor || 0,
    mode: scope.actualMode,
  };
}

async function filterResolvedSuggestions(octokit, owner, repo, pullNumber, suggestions) {
  try {
    if (typeof octokit.graphql === 'function') {
      const resolvedThreads = new Map();
      let cursor = null;
      do {
        const data = await octokit.graphql(`
          query($owner: String!, $repo: String!, $pullNumber: Int!, $cursor: String) {
            repository(owner: $owner, name: $repo) {
              pullRequest(number: $pullNumber) {
                reviewThreads(first: 100, after: $cursor) {
                  nodes {
                    isResolved
                    comments(first: 100) {
                      nodes { path line originalLine body }
                    }
                  }
                  pageInfo { hasNextPage endCursor }
                }
              }
            }
          }
        `, { owner, repo, pullNumber, cursor });
        const threads = data.repository.pullRequest.reviewThreads;
        for (const thread of threads.nodes) {
          if (!thread.isResolved) {
            continue;
          }
          for (const comment of thread.comments.nodes) {
            const key = `${comment.path}:${comment.line || comment.originalLine}`;
            if (!resolvedThreads.has(key)) {
              resolvedThreads.set(key, []);
            }
            resolvedThreads.get(key).push(comment);
          }
        }
        cursor = threads.pageInfo.hasNextPage ? threads.pageInfo.endCursor : null;
      } while (cursor);
      return suggestions.filter(suggestion => !findSimilarThread(resolvedThreads, suggestion));
    }

    // Retain support for Octokit-compatible clients that do expose resolution state.
    const comments = [];
    let page = 1;
    while (true) {
      const { data } = await octokit.rest.pulls.listReviewComments({
        owner,
        repo,
        pull_number: pullNumber,
        per_page: PER_PAGE,
        page,
      });
      comments.push(...data);
      if (data.length < PER_PAGE) break;
      page++;
    }

    const resolvedThreads = new Map();
    for (const comment of comments) {
      if (comment.state === 'RESOLVED' || comment.resolved) {
        const key = `${comment.path}:${comment.line || comment.original_line}`;
        if (!resolvedThreads.has(key)) {
          resolvedThreads.set(key, []);
        }
        resolvedThreads.get(key).push(comment);
      }
    }

    return suggestions.filter(suggestion => !findSimilarThread(resolvedThreads, suggestion));
  } catch (err) {
    core?.warning(`Could not filter resolved suggestions: ${err.message}`);
    return suggestions;
  }
}

async function getExistingCommentThreads(octokit, owner, repo, pullNumber) {
  try {
    const comments = [];
    let page = 1;
    while (true) {
      const { data } = await octokit.rest.pulls.listReviewComments({
        owner,
        repo,
        pull_number: pullNumber,
        per_page: PER_PAGE,
        page,
      });
      comments.push(...data);
      if (data.length < PER_PAGE) break;
      page++;
    }

    const threads = new Map();
    for (const comment of comments) {
      const key = `${comment.path}:${comment.line || comment.original_line || 'noline'}`;
      if (!threads.has(key)) {
        threads.set(key, []);
      }
      threads.get(key).push(comment);
    }
    return threads;
  } catch (err) {
    core?.warning(`Failed to fetch existing threads: ${err.message}`);
    return new Map();
  }
}

async function getIssueComments(octokit, owner, repo, pullNumber) {
  const comments = [];
  let page = 1;
  while (true) {
    const { data } = await octokit.rest.issues.listComments({
      owner,
      repo,
      issue_number: pullNumber,
      per_page: PER_PAGE,
      page,
    });
    comments.push(...data);
    if (data.length < PER_PAGE) break;
    page++;
  }
  return comments;
}

async function upsertReviewComment(octokit, owner, repo, pullNumber, body, knownComments = null) {
  const comments = knownComments || await getIssueComments(octokit, owner, repo, pullNumber);
  const existing = comments.find(comment => comment.body?.includes(COMMENT_MARKER));

  if (existing) {
    await octokit.rest.issues.updateComment({
      owner,
      repo,
      comment_id: existing.id,
      body,
    });
    core?.info('Review comment updated.');
  } else {
    await octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: pullNumber,
      body,
    });
    core?.info('Review comment posted.');
  }
}

async function run() {
  await loadActionsToolkit();
  const apiKey = core.getInput('ZAI_API_KEY', { required: true });
  core.setSecret(apiKey);
  const deepModel = core.getInput('ZAI_MODEL') || 'glm-4.7';
  const fastModel = (core.getInput('ZAI_MODEL_FAST') || '').trim();
  const twoTierRouting = !!fastModel && fastModel !== deepModel;
  const fastStreamInput = (core.getInput('ZAI_STREAM_FAST') || 'true').trim().toLowerCase();
  if (!['true', 'false'].includes(fastStreamInput)) {
    core.setFailed('ZAI_STREAM_FAST must be true or false.');
    return;
  }
  const fastStream = fastStreamInput === 'true';
  const modelEscalation = twoTierRouting
    && (core.getInput('ZAI_MODEL_ESCALATION') || 'true').trim().toLowerCase() !== 'false';
  const systemPrompt = core.getInput('ZAI_SYSTEM_PROMPT');
  const reviewerName = core.getInput('ZAI_REVIEWER_NAME');
  const excludePatterns = core.getInput('EXCLUDE_PATTERNS')
    .split(',')
    .map(pattern => pattern.trim())
    .filter(Boolean);
  const parsedMaxDiffChars = Number.parseInt(core.getInput('MAX_DIFF_CHARS'), 10);
  const maxDiffChars = Number.isInteger(parsedMaxDiffChars) && parsedMaxDiffChars >= 0
    ? parsedMaxDiffChars
    : 0;
  const reasoningEffort = normalizeReasoningEffort(core.getInput('ZAI_REASONING_EFFORT'));
  const maxOutputTokens = parseBoundedInteger(
    core.getInput('ZAI_MAX_OUTPUT_TOKENS'),
    DEFAULT_MAX_OUTPUT_TOKENS,
    1024,
    131072,
    'ZAI_MAX_OUTPUT_TOKENS'
  );
  const requestTimeoutSeconds = parseBoundedInteger(
    core.getInput('ZAI_REQUEST_TIMEOUT_SECONDS'),
    DEFAULT_REQUEST_TIMEOUT_MS / 1000,
    60,
    3600,
    'ZAI_REQUEST_TIMEOUT_SECONDS'
  );
  const maxChunkSize = parseBoundedInteger(
    core.getInput('MAX_CHUNK_CHARS'),
    DEFAULT_MAX_CHUNK_SIZE,
    MIN_FALLBACK_CHUNK_SIZE,
    50000,
    'MAX_CHUNK_CHARS'
  );
  const configuredReviewMode = normalizeReviewMode(core.getInput('ZAI_REVIEW_MODE'));
  const rawAuditChars = Number.parseInt(core.getInput('ZAI_UNCHANGED_AUDIT_CHARS'), 10);
  const unchangedAuditChars = Number.isInteger(rawAuditChars)
    && rawAuditChars >= 0
    && rawAuditChars <= 50000
    ? rawAuditChars
    : DEFAULT_UNCHANGED_AUDIT_CHARS;
  if (core.getInput('ZAI_UNCHANGED_AUDIT_CHARS') && rawAuditChars !== unchangedAuditChars) {
    core.warning(
      `ZAI_UNCHANGED_AUDIT_CHARS must be between 0 and 50000; using ${DEFAULT_UNCHANGED_AUDIT_CHARS}.`
    );
  }
  const apiOptions = {
    reasoningEffort,
    maxOutputTokens,
    requestTimeoutMs: requestTimeoutSeconds * 1000,
    endpoint: parsePrimaryApiUrl(core.getInput('ZAI_API_URL')),
  };
  const fastTierApiOptions = { ...apiOptions, stream: fastStream };
  const fallbackApiKey = core.getInput('FALLBACK_API_KEY');
  if (fallbackApiKey.trim()) {
    core.setSecret(fallbackApiKey.trim());
  }
  const fallback = parseFallbackProvider({
    apiKey: fallbackApiKey,
    apiUrl: core.getInput('FALLBACK_API_URL'),
    model: core.getInput('FALLBACK_MODEL'),
  });
  const fastApiKey = core.getInput('FAST_API_KEY').trim();
  if (fastApiKey) {
    core.setSecret(fastApiKey);
  }
  // The dedicated fast provider only matters with two-tier routing; without a
  // distinct fast model there is no fast tier to serve.
  let fastProvider = null;
  if (twoTierRouting) {
    fastProvider = parseFastProvider({
      apiKey: fastApiKey,
      apiUrl: core.getInput('FAST_API_URL'),
      model: core.getInput('FAST_MODEL'),
    });
  } else if (fastApiKey) {
    core.warning('FAST_API_KEY is set, but two-tier model routing is not enabled; the fast provider is ignored.');
  }
  const fastApiOptions = fastProvider
    ? { ...fastTierApiOptions, endpoint: fastProvider.apiUrl, errorPrefix: FAST_ERR_PREFIX }
    : null;
  const token = core.getInput('GITHUB_TOKEN');
  core.setSecret(token);
  let threadSimilarityThreshold = parseFloat(core.getInput('ZAI_THREAD_SIMILARITY_THRESHOLD'));
  if (isNaN(threadSimilarityThreshold) || threadSimilarityThreshold < 0 || threadSimilarityThreshold > 1) {
    threadSimilarityThreshold = 0.6;
  }
  const { context } = github;
  const { owner, repo } = context.repo;
  const pullNumber = context.payload.pull_request?.number;

  if (!pullNumber) {
    core.setFailed('This action only runs on pull_request events.');
    return;
  }

  const headSha = context.payload.pull_request?.head?.sha;
  if (!headSha) {
    core.warning('Missing pull request head SHA. Inline suggestions may not work correctly.');
  }

  const octokit = github.getOctokit(token);
  const labels = context.payload.pull_request?.labels || [];
  const modeResolution = resolveReviewMode(configuredReviewMode, labels);
  if (modeResolution.labelModes.length > 1) {
    core.warning(
      `Conflicting Z.ai review mode labels (${modeResolution.labelModes.join(', ')}); using ${modeResolution.mode}.`
    );
  } else if (modeResolution.labelModes.length === 1) {
    core.info(`Review mode overridden by label: ${modeResolution.mode}.`);
  }

  const routeResolution = ModelRouter.resolveModelRoute(labels);
  if (twoTierRouting) {
    core.info(
      `Two-tier model routing enabled: deep=${deepModel}, fast=${fastProvider ? fastProvider.model : fastModel}`
        + `${fastProvider ? ` via ${new URL(fastProvider.apiUrl).host}` : ''}, `
        + `escalation=${modelEscalation ? 'on' : 'off'}.`
    );
    if (routeResolution.labelTiers.length > 1) {
      core.warning(
        `Conflicting Z.ai model labels (${routeResolution.labelTiers.join(', ')}); using deep.`
      );
    } else if (routeResolution.tier) {
      core.info(`Model tier overridden by label: ${routeResolution.tier}.`);
    }
  }

  // FeedbackLearning repoId: owner/repo
  const repoId = `${owner}/${repo}`;

  core.info(`Fetching changed files for PR #${pullNumber}...`);

  const issueComments = await getIssueComments(octokit, owner, repo, pullNumber);
  const existingReviewComment = issueComments.find(comment => comment.body?.includes(COMMENT_MARKER));
  const previousState = parseReviewState(existingReviewComment?.body);
  const files = await getChangedFiles(octokit, owner, repo, pullNumber);
  const filteredFullFiles = filterFiles(files, excludePatterns);
  const excludedFiles = files
    .filter(file => !filteredFullFiles.includes(file))
    .map(file => file.filename);
  const scope = await determineReviewScope({
    octokit,
    owner,
    repo,
    requestedMode: modeResolution.mode,
    previousState,
    headSha,
    fullFiles: filteredFullFiles,
    auditChars: unchangedAuditChars,
  });
  const scopedFiles = filterFiles(scope.files, excludePatterns);
  const patchlessFiles = scopedFiles.filter(file => !file.patch).map(file => file.filename);
  const limited = limitFilesByDiffChars(scopedFiles, maxDiffChars);
  const reviewFiles = limited.files;
  const scopeNotice = buildScopeNotice(scope);
  const scopeCoverageWarning = buildCoverageWarning({
    excludedFiles,
    patchlessFiles,
    skippedFiles: limited.skippedFiles,
  });
  const successfulState = /^[0-9a-f]{40}$/i.test(headSha || '')
    ? buildNextReviewState(previousState, scope, headSha)
    : previousState;

  core.info(
    `Selected ${scope.actualMode} review scope: ${scope.deltaFileCount} delta/full file(s), `
      + `${scope.auditFileCount} rotating audit section(s).`
  );
  if (excludedFiles.length > 0) {
    core.info(`Excluded ${excludedFiles.length} file(s) matching EXCLUDE_PATTERNS.`);
  }
  if (limited.skippedFiles.length > 0) {
    core.warning(`Skipped ${limited.skippedFiles.length} file(s) over MAX_DIFF_CHARS.`);
  }

  if (!reviewFiles.some(f => f.patch)) {
    const emptyReview = ConversationalFeedback.formatReview('');
    const body = buildCommentBody(
      reviewerName,
      [scopeNotice, scopeCoverageWarning, emptyReview].filter(Boolean).join('\n\n'),
      successfulState
    );
    await upsertReviewComment(octokit, owner, repo, pullNumber, body, issueComments);
    core.info('No patchable changes found within the configured review scope.');
    return;
  }

  // --- SecurityCheck integration ---
  // Load custom patterns from .zai-review.yaml
  const workspaceRoot = process.env.GITHUB_WORKSPACE || process.cwd();
  const customPatterns = SecurityCheck.loadCustomPatterns(workspaceRoot);
  if (customPatterns.length > 0) {
    core.info(`Loaded ${customPatterns.length} custom security pattern(s) from .zai-review.yaml`);
  }

  const securityReviewFiles = scope.actualMode === 'full'
    ? reviewFiles
    : reviewFiles.filter(file => file.reviewScope === 'delta');
  const securityFindings = SecurityCheck.checkSecurity(securityReviewFiles, customPatterns);
  if (securityFindings.length > 0) {
    core.warning(`Security findings detected: ${securityFindings.length}`);
    for (const finding of securityFindings) {
      core.warning(`[${finding.severity}] ${finding.path}:${finding.line} - ${finding.message}`);
    }
  }

  const chunks = splitIntoChunks(reviewFiles, maxChunkSize);
  const splitFiles = new Set(
    chunks.flat().filter(file => file.splitTotal > 1).map(file => file.filename)
  );
  const coverageWarning = [
    scopeNotice,
    buildCoverageWarning({
      excludedFiles,
      patchlessFiles,
      skippedFiles: limited.skippedFiles,
    }),
  ].filter(Boolean).join('\n\n');
  const streamModeDescription = twoTierRouting
    ? `deep streaming and fast ${fastStream ? 'streaming' : 'non-streaming'}`
    : 'streaming';
  core.info(
    `Processing ${reviewFiles.length} file(s) in ${chunks.length} chunk(s) with `
      + `${reasoningEffort} reasoning, ${maxOutputTokens} max output tokens, `
      + `${maxChunkSize} max patch characters, ${streamModeDescription}, and a `
      + `${requestTimeoutSeconds}s inactivity timeout.`
  );
  if (splitFiles.size > 0) {
    core.info(`Split ${splitFiles.size} oversized file patch(es) across bounded request sections without omitting content.`);
  }

  const reviews = [];
  const failedChunks = [];
  let primaryUnavailable = false;
  let fastUnavailable = false;
  let fastDemotedStreak = 0;

  for (let i = 0; i < chunks.length; i++) {
    let tier = 'deep';
    let routeSource = 'single';
    if (twoTierRouting) {
      if (routeResolution.tier) {
        tier = routeResolution.tier;
        routeSource = 'label';
      } else {
        const classified = ModelRouter.classifyChunk(chunks[i]);
        tier = classified.tier;
        routeSource = 'classifier';
        if (classified.tier === 'deep') {
          core.info(`Chunk ${i + 1}/${chunks.length} routed to ${deepModel}: ${classified.reasons.join('; ')}`);
        }
      }
    }
    // A dedicated fast provider serves the fast tier on its own quota; the
    // Z.ai fast model stays configured as its same-tier backstop and as the
    // fast tier for repositories without the extra inputs. Once the provider
    // rate-limits, the Z.ai fast model takes over as primary for the window
    // and the provider is demoted to the backstop slot, where failing Z.ai
    // fast traffic keeps re-probing it for recovery.
    const fastProviderAttempt = fastProvider
      ? { model: fastProvider.model, apiKey: fastProvider.apiKey, apiOptions: fastApiOptions, provider: 'fast' }
      : null;
    const zaiFastAttempt = { model: fastModel, apiKey, apiOptions: fastTierApiOptions, provider: 'zai' };
    // Every FAST_REPROBE_EVERY-th fast chunk restores the provider as primary
    // for one probe; an answer clears the latch, another failure just demotes
    // it again, so a transient 429 never costs the rest of the run.
    const probeFast = fastUnavailable && fastDemotedStreak >= FAST_REPROBE_EVERY;
    const providerHealthy = !!fastProviderAttempt && (!fastUnavailable || probeFast);
    const onZai = !(tier === 'fast' && providerHealthy);
    const primary = onZai
      ? { ...zaiFastAttempt, model: tier === 'deep' ? deepModel : fastModel,
        apiOptions: tier === 'deep' ? apiOptions : fastTierApiOptions, tier }
      : { ...fastProviderAttempt, tier };
    const deputy = providerHealthy ? fastProviderAttempt : zaiFastAttempt;

    core.info(`Processing chunk ${i + 1}/${chunks.length} (${chunks[i].length} file section(s)) with ${primary.model}...`);
    // A classifier-routed deep chunk that hits the API rate limit degrades to
    // the fast tier. Label-forced deep chunks keep their explicit routing.
    const outcome = await reviewChunkWithFallbacks({
      chunk: {
        systemPrompt,
        chunkFiles: chunks[i],
        chunkIndex: i,
        totalChunks: chunks.length,
        maxChunkSize,
        scopeMode: scope.actualMode,
        customPatterns,
      },
      primary: {
        ...primary,
        degrade: twoTierRouting && tier === 'deep' && routeSource === 'classifier' ? deputy : null,
        // A fast chunk served by its own provider keeps the Z.ai fast model
        // as a same-tier backstop before the outage fallback — but not while
        // Z.ai is rate-limited, when the request would 429 anyway. While the
        // provider is demoted, it sits in the same slot as the recovery probe.
        secondary: tier === 'fast' && fastProvider
          ? (providerHealthy ? (primaryUnavailable ? null : zaiFastAttempt) : fastProviderAttempt)
          : null,
      },
      fallback,
      // A label pins the chunk's tier, so label-forced chunks are not
      // reordered fallback-first while Z.ai is rate-limited. A fast chunk
      // served by its own provider is unaffected by Z.ai rate limits.
      skipPrimary: primaryUnavailable && routeSource !== 'label' && onZai,
      label: `Chunk ${i + 1}/${chunks.length}`,
    });
    // A Z.ai rate limit usually lasts the plan window, so later chunks try the
    // fallback first; any Z.ai answer, including as a backstop, ends that.
    primaryUnavailable = nextPrimaryUnavailable({ outcome, fallback, wasUnavailable: primaryUnavailable });
    if (tier === 'fast' && fastUnavailable) {
      fastDemotedStreak = providerHealthy ? 0 : fastDemotedStreak + 1;
    }
    fastUnavailable = nextFastUnavailable({ outcome, wasUnavailable: fastUnavailable });
    if (!fastUnavailable) {
      fastDemotedStreak = 0;
    }
    if (outcome.result) {
      outcome.result.labelForced = routeSource === 'label';
      reviews.push(outcome.result);
      continue;
    }

    core.warning(`Chunk ${i + 1}/${chunks.length} failed: ${outcome.error}`);
    failedChunks.push({ index: i, error: outcome.error });
    reviews.push({ index: i, rawReview: '', review: `**Error reviewing this chunk:** ${outcome.error}`, error: outcome.error, success: false });
  }

  // Second pass: fast-reviewed chunks that trip security signals are
  // re-reviewed by the deep model, so risky code is seen by both tiers.
  // Label-forced fast chunks and chunks that only reached the fast tier
  // through rate-limit fallback are left alone.
  if (modelEscalation && primaryUnavailable) {
    core.info('Skipping deep escalation: Z.ai was rate-limited during this run.');
  } else if (modelEscalation) {
    for (const review of reviews) {
      if (!review.success || review.tier !== 'fast' || review.labelForced) continue;
      const escalation = ModelRouter.needsDeepReview(
        chunks[review.index],
        review.rawReview,
        customPatterns
      );
      if (!escalation.escalate) continue;
      core.info(`Escalating chunk ${review.index + 1} to ${deepModel}: ${escalation.reasons.join('; ')}`);
      try {
        const escalated = await reviewOneChunk({
          apiKey,
          model: deepModel,
          systemPrompt,
          chunkFiles: chunks[review.index],
          chunkIndex: review.index,
          totalChunks: chunks.length,
          maxChunkSize,
          apiOptions,
          scopeMode: scope.actualMode,
          customPatterns,
        });
        escalated.tier = 'escalated';
        reviews[review.index] = escalated;
      } catch (err) {
        core.warning(`Deep escalation of chunk ${review.index + 1} failed; keeping the fast review: ${err.message}`);
      }
    }
  }

  if (failedChunks.length > 0) {
    core.warning(`${failedChunks.length} chunk(s) failed out of ${chunks.length}`);
    if (failedChunks.length === chunks.length) {
      core.setFailed('All review chunks failed. No review could be generated.');
      return;
    }
  }

  if (chunks.length > 1) {
    const successfulChunks = reviews.filter(review => review.success).length;
    core.info(formatChunkMergeSummary(successfulChunks, chunks.length));
  }

  // Extract actionable suggestions count for formatting
  let actionableSuggestions = extractActionableSuggestions(reviews);

  // Adapt and filter suggestions before posting
  actionableSuggestions = FeedbackLearning.adapt(repoId, actionableSuggestions);

  // Filter out already-resolved suggestions
  if (actionableSuggestions.length > 0) {
    actionableSuggestions = await filterResolvedSuggestions(
      octokit, owner, repo, pullNumber, actionableSuggestions
    );
  }

  const routingNotice = twoTierRouting || reviews.some(review => review.tier === FALLBACK_TIER)
    ? buildModelRoutingNotice({ deepModel, fallbackModel: fallback?.model, reviews })
    : '';
  const combinedReview = buildCombinedReview(
    reviews,
    chunks.length,
    actionableSuggestions.length,
    [coverageWarning, routingNotice].filter(Boolean).join('\n\n')
  );

  // Only advance the delta baseline after every selected chunk completed.
  const persistedState = failedChunks.length === 0 ? successfulState : previousState;
  const body = buildCommentBody(reviewerName, combinedReview, persistedState);

  await upsertReviewComment(octokit, owner, repo, pullNumber, body, issueComments);

  // Inline suggestion integration
  if (actionableSuggestions.length > 0) {
    try {
      // Fetch existing comment threads for threading support
      let existingThreads = null;
      try {
        existingThreads = await getExistingCommentThreads(octokit, owner, repo, pullNumber);
      } catch (err) {
        core.warning(`Could not fetch existing threads: ${err.message}`);
        existingThreads = new Map();
      }

      const postedSuggestions = await InlineSuggestion.postSuggestions(octokit, {
        owner,
        repo,
        pullNumber,
        suggestions: actionableSuggestions,
        existingThreads,
        headSha: context.payload.pull_request?.head?.sha,
        threadSimilarityThreshold,
      });

      if (postedSuggestions > 0) {
        core.info(`Posted ${postedSuggestions} inline suggestion(s).`);
      }
    } catch (err) {
      core.warning(`Inline suggestions skipped: ${err.message}`);
    }
  }

}

if (__nccwpck_require__.c[__nccwpck_require__.s] === module) {
  run().catch(async err => {
    await loadActionsToolkit();
    core.setFailed(err.message);
  });
}

module.exports = {
  getChangedFiles,
  getIncrementalFiles,
  hydratePatchesFromUnifiedDiff,
  splitIntoChunks,
  splitPatchAtLineBoundary,
  matchesPattern,
  filterFiles,
  limitFilesByDiffChars,
  buildChunkPrompt,
  buildCombinedReview,
  buildChunkFailureWarning,
  buildCoverageWarning,
  buildCommentBody,
  buildModelRoutingNotice,
  decorateChunkReview,
  reviewOneChunk,
  parseFallbackProvider,
  parsePrimaryApiUrl,
  parseFastProvider,
  reviewChunkWithFallbacks,
  nextPrimaryUnavailable,
  nextFastUnavailable,
  extractActionableSuggestions,
  formatApiRequestLabel,
  formatChunkMergeSummary,
  formatSecurityFindingsForReview,
  filterResolvedSuggestions,
  calculateSimilarity,
  getExistingCommentThreads,
  findSimilarThread,
  callZaiApi,
  callZaiApiWithRetry,
  buildZaiRequestBody,
  parseSseEventData,
  getStreamCompletionError,
  parseRetryAfter,
  isRetryableError,
  isRequestTimeoutError,
  isOutputLimitError,
  calculateRetryDelay,
  normalizeReasoningEffort,
  normalizeReviewMode,
  resolveReviewMode,
  parseReviewState,
  buildReviewStateMarker,
  selectRotatingAuditFiles,
  buildScopeNotice,
  determineReviewScope,
  buildNextReviewState,
  hashString,
  RETRY_CONFIG,
};


/***/ }),

/***/ 9565:
/***/ ((module) => {

// Handles conversational feedback logic for code review
class ConversationalFeedback {
  /**
   * Parses raw review text and extracts findings with severity and details
   * @param {string} rawReview - Raw review text
   * @returns {Array} Array of finding objects with severity, title, problem, impact, fix, prompt
   * @private
   */
  static parseFindings(rawReview) {
    if (!rawReview || typeof rawReview !== 'string') {
      return [];
    }

    const findings = [];
    const lines = rawReview.split('\n');
    let current = null;
    let currentSection = null;
    let activeSeverity = null;

    const flushCurrent = () => {
      if (!current || (!current.title && !current.location)) {
        current = null;
        currentSection = null;
        return;
      }

      findings.push({
        ...current,
        problem: current.problem.trim(),
        impact: current.impact.trim(),
        fix: current.fix.trim(),
        prompt: current.prompt.trim()
      });
      current = null;
      currentSection = null;
    };

    for (const line of lines) {
      const trimmed = line.trim();

      if (!trimmed) {
        continue;
      }

      // Skip chunk boundary markers (structural separators between combined chunks)
      if (trimmed.match(/^#{2,}\s+Chunk\s+\d+\/\d+/) || trimmed === '---' || trimmed === '• --') {
        flushCurrent();
        activeSeverity = null;
        continue;
      }

      // Match severity patterns: [SEVERITY] File:Line - Title or (outside diff) prefix
      const bracketedFinding = parseBracketedFindingHeading(trimmed);
      if (bracketedFinding) {
        flushCurrent();
        activeSeverity = bracketedFinding.severity;
        current = bracketedFinding;
        continue;
      }

      const severityBanner = parseSeverityBanner(trimmed);
      if (severityBanner) {
        flushCurrent();
        activeSeverity = severityBanner;
        continue;
      }

      if (isNarrativeFiller(trimmed)) {
        flushCurrent();
        continue;
      }

      const contextualFinding = activeSeverity
        ? parseContextualFindingHeading(trimmed, activeSeverity)
        : null;
      if (contextualFinding) {
        flushCurrent();
        current = contextualFinding;
        continue;
      }

      if (!current) continue;

      // Match section headers within a finding and capture inline content
      const problemMatch = trimmed.match(/^\*{2}Problem:\*{2}\s*(.*)/i);
      if (problemMatch) {
        currentSection = 'problem';
        if (problemMatch[1]) current.problem = problemMatch[1];
        continue;
      }
      const impactMatch = trimmed.match(/^\*{2}Impact:\*{2}\s*(.*)/i);
      if (impactMatch) {
        currentSection = 'impact';
        if (impactMatch[1]) current.impact = impactMatch[1];
        continue;
      }
      const fixMatch = trimmed.match(/^\*{2}Suggested fix:\*{2}\s*(.*)/i);
      if (fixMatch) {
        currentSection = 'fix';
        if (fixMatch[1]) current.fix = fixMatch[1];
        continue;
      }
      const promptMatch = trimmed.match(/^\*{2}Prompt for AI Agents:\*{2}\s*(.*)/i);
      if (promptMatch) {
        currentSection = 'prompt';
        if (promptMatch[1]) current.prompt = promptMatch[1];
        continue;
      }

      // Append to current section
      if (currentSection) {
        if (current[currentSection]) {
          current[currentSection] += '\n' + line;
        } else {
          current[currentSection] = line;
        }
      } else if (current.problem) {
        current.problem += '\n' + line;
      } else {
        current.problem = line;
      }
    }

    flushCurrent();

    return findings;
  }

  /**
   * Groups findings by severity level
   * @param {Array} findings - Array of finding objects
   * @returns {Object} Object with critical, major, minor arrays
   * @private
   */
  static groupBySeverity(findings) {
    const grouped = {
      critical: [],
      major: [],
      minor: [],
      info: []
    };

    for (const finding of findings) {
      switch (finding.severity) {
      case 'critical':
      case 'blocker':
        grouped.critical.push(finding);
        break;
      case 'major':
        grouped.major.push(finding);
        break;
      case 'minor':
        grouped.minor.push(finding);
        break;
      case 'info':
      default:
        grouped.info.push(finding);
      }
    }

    return grouped;
  }

  /**
   * Formats a single finding with all its details
   * @param {Object} finding - Finding object with severity, title, problem, impact, fix, prompt
   * @returns {string} Formatted finding in markdown
   * @private
   */
  static formatFinding(finding) {
    const heading = finding.location && finding.location !== finding.title
      ? `${finding.location} - ${finding.title}`
      : finding.title;
    let output = `**${heading}**`;

    if (finding.isOutsideDiff) {
      output = `**(outside diff) ${heading}**`;
    }

    if (finding.problem) {
      output += `\n**Problem:** ${finding.problem}`;
    }

    if (finding.impact) {
      output += `\n**Impact:** ${finding.impact}`;
    }

    if (finding.fix) {
      output += `\n**Suggested fix:**\n${finding.fix}`;
    }

    if (finding.prompt) {
      output += `\n**Prompt for AI Agents:**\n${finding.prompt}`;
    }

    return output;
  }

  /**
   * Builds a context-aware, developer-friendly review prompt for Z.ai
   * @param {Array} files - PR files (with patch, filename, status)
   * @param {number} chunkIndex - Index of this chunk
   * @param {number} totalChunks - Total number of chunks
   * @returns {string} Prompt for Z.ai
   */
  static buildPrompt(files, chunkIndex, totalChunks) {
    const diffs = files
      .filter(f => f.patch)
      .map(f => {
        const section = f.splitTotal > 1
          ? `, section ${f.splitPart}/${f.splitTotal}`
          : '';
        const scope = f.reviewScope && f.reviewScope !== 'full'
          ? `, ${f.reviewScope}`
          : '';
        return `### ${f.filename} (${f.status}${section}${scope})\n\u0060\u0060\u0060diff\n${f.patch}\n\u0060\u0060\u0060`;
      })
      .join('\n\n');

    let prompt = [
      'You are a friendly, expert code reviewer. Review the following pull request changes and provide clear, actionable, and developer-friendly feedback.',
      'Focus on bugs, logic errors, security issues, and meaningful improvements. Skip trivial style comments.',
      'Write in a conversational, encouraging tone. Use bullet points for clarity. Suggest concrete next steps where possible.',
      'Only emit a suggestion marker when you have a high-confidence, line-specific replacement for code shown in the diff.',
      'Use this exact format for each actionable inline fix: [[suggestion:path:<file path>:line:<new file line>:<short summary>:<replacement code>]].',
      'Do not emit suggestion markers for uncertain advice, general feedback, or code that is not visible in the diff.',
      '',
    ].join(' ');

    const scopes = new Set(files.map(file => file.reviewScope).filter(Boolean));
    if (scopes.has('delta')) {
      prompt += [
        '\n\nThis is a follow-up review. Sections marked "delta" contain only changes since the last completed review.',
        'Prioritize whether those changes correctly address earlier feedback and whether they introduce regressions.',
        'Do not re-raise an unchanged concern merely because surrounding PR code is visible.',
      ].join(' ');
    }
    if (scopes.has('audit')) {
      prompt += [
        '\n\nSections marked "audit" are a rotating sample of older PR changes.',
        'Report only high-confidence, meaningful issues in that sample; avoid speculative or stylistic churn.',
      ].join(' ');
    }

    // Add format instructions
    const formatInstructions = `
Format each finding as follows:

## [SEVERITY] File:Line - Brief Title
**Problem:** Description of the issue
**Impact:** Why this matters
**Suggested fix:**
\`\`\`diff
- bad code
+ good code
\`\`\`
**Prompt for AI Agents:**
\`\`\`
Specific instructions for AI verification and fix.
\`\`\`

Group findings by severity: BLOCKER > CRITICAL > Major > Minor > Info.
Mark findings outside the diff with "(outside diff)" before the title.
Do not include conversational introductions, praise, summaries, or sign-offs.
Do not emit standalone severity banners such as "## CRITICAL" or "## Major".
Do not mention chunk numbers, part numbers, or headings such as "Code Review: Part X/Y".
If a finding cannot follow the required structure, omit it rather than writing free-form commentary.
`.trim();

    prompt += '\n\n' + formatInstructions;

    if (totalChunks > 1) {
      prompt += `\n\n[This is part ${chunkIndex + 1} of ${totalChunks} in a large code review. Focus only on this section.]\n`;
    }

    prompt += '\n\n' + diffs;
    return prompt;
  }

  /**
   * Post-processes Z.ai feedback for clarity and developer-friendliness
   * @param {string} feedback - Raw Z.ai response
   * @returns {string} Cleaned, actionable feedback
   */
  static postProcess(feedback) {
    if (!feedback) return '';
    // Remove excessive apologies, generic phrases, and ensure bullet points
    let result = feedback
      .replace(/(?:(?:I\s+)?(?:have|has) reviewed(?: the)? changes?\.?|Here(?: are| is) (?:my|the)? feedback:?|Below (?:are|is) (?:my|the)? (?:feedback|comments):?)/gi, '')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/^-\s*/gm, '• ')
      .trim();
    // Ensure at least one actionable suggestion
    if (!/• /.test(result)) {
      result = '• ' + result;
    }
    return result;
  }

  /**
   * Separates outside-diff comments from inline comments based on "(outside diff)" markers
   * @param {string} rawReview - Raw review text from the AI
   * @returns {Object} Object with inlineComments and outsideDiffComments
   */
  static separateOutsideDiffComments(rawReview) {
    if (!rawReview || typeof rawReview !== 'string') {
      return { inlineComments: '', outsideDiffComments: [] };
    }

    const inlineComments = [];
    const outsideDiffComments = [];

    const lines = rawReview.split('\n');
    let currentFinding = null;
    let currentOutside = false;

    const flushCurrent = () => {
      if (!currentFinding) {
        return;
      }
      if (currentOutside) {
        outsideDiffComments.push(currentFinding);
      } else {
        inlineComments.push(...currentFinding.content);
      }
      currentFinding = null;
      currentOutside = false;
    };

    for (const line of lines) {
      const isOutsideMarker = /\(outside (?:the )?diff\)/i.test(line);
      const isFindingHeading = /^(?:[•*-]\s*)?#{1,3}\s+\[/.test(line);

      if (isFindingHeading) {
        flushCurrent();
        currentFinding = { line, content: [line] };
        currentOutside = isOutsideMarker;
      } else if (!currentFinding) {
        inlineComments.push(line);
      } else if (currentFinding) {
        currentFinding.content.push(line);
      }
    }

    flushCurrent();

    return { inlineComments: inlineComments.join('\n'), outsideDiffComments };
  }

  /**
   * Formats outside-diff comments into a collapsible section grouped by file
   * @param {Array} outsideDiffComments - Array of outside-diff comment objects
   * @returns {string} Formatted markdown section or empty string if no comments
   */
  static formatOutsideDiffSection(outsideDiffComments) {
    if (!outsideDiffComments || outsideDiffComments.length === 0) {
      return '';
    }

    let output = `\n<details>\n<summary>⚠️ Outside diff range comments (${outsideDiffComments.length})</summary><blockquote>\n\n`;

    const byFile = {};
    for (const comment of outsideDiffComments) {
      const content = comment.content.join('\n');
      const parsedFinding = ConversationalFeedback.parseFindings(content)[0];
      const fileMatch = content.match(/`([^`]+)`/);
      let file = parsedFinding?.location || (fileMatch ? fileMatch[1] : 'General');
      // Extract just the filename without line number (e.g., "src/foo.js:5" -> "src/foo.js")
      file = file.split(':')[0];
      if (!byFile[file]) byFile[file] = [];
      byFile[file].push(comment);
    }

    for (const [file, comments] of Object.entries(byFile)) {
      output += `<details>\n<summary>${file} (${comments.length})</summary><blockquote>\n\n`;
      for (const comment of comments) {
        output += comment.content.join('\n') + '\n\n';
      }
      output += '</blockquote></details>\n\n';
    }

    output += '</blockquote></details>\n';
    return output;
  }

  /**
   * Formats raw review text into a structured markdown output with collapsible sections
   * @param {string} rawReview - Raw review text from the AI
   * @param {Object} options - Formatting options
   * @param {number} options.actionableCount - Number of actionable comments posted inline
   * @param {boolean} options.hasCriticalOutsideDiff - Whether critical comments exist outside diff
   * @param {Array} options.outsideDiffComments - Array of outside-diff comment objects
   * @returns {string} Formatted review with collapsible sections grouped by severity
   */
  static formatReview(rawReview, options = {}) {
    const {
      actionableCount = 0,
      hasCriticalOutsideDiff = false,
      outsideDiffComments = []
    } = options;

    let output = `**Actionable suggestions identified: ${actionableCount}**\n\n`;

    if (actionableCount > 0) {
      output += '> [!NOTE]\n> Inline suggestions are posted on a best-effort basis; GitHub may reject invalid or outdated diff anchors.\n\n';
    }

    if (hasCriticalOutsideDiff) {
      output += '> [!CAUTION]\n> Some comments are outside the diff and can\'t be posted inline due to platform limitations.\n\n';
    }

    // Parse and group findings by severity
    const findings = ConversationalFeedback.parseFindings(rawReview)
      .filter(finding => outsideDiffComments.length === 0 || !finding.isOutsideDiff);
    const grouped = ConversationalFeedback.groupBySeverity(findings);

    // Add critical section
    if (grouped.critical.length > 0) {
      output += `<details>\n<summary>🔴 Critical/BLOCKER findings (${grouped.critical.length})</summary><blockquote>\n\n`;
      output += grouped.critical.map(f => ConversationalFeedback.formatFinding(f)).join('\n\n');
      output += '\n\n</blockquote></details>\n\n';
    }

    // Add major section
    if (grouped.major.length > 0) {
      output += `<details>\n<summary>🟠 Major comments (${grouped.major.length})</summary><blockquote>\n\n`;
      output += grouped.major.map(f => ConversationalFeedback.formatFinding(f)).join('\n\n');
      output += '\n\n</blockquote></details>\n\n';
    }

    // Add minor section
    if (grouped.minor.length > 0) {
      output += `<details>\n<summary>🟡 Minor comments (${grouped.minor.length})</summary><blockquote>\n\n`;
      output += grouped.minor.map(f => ConversationalFeedback.formatFinding(f)).join('\n\n');
      output += '\n\n</blockquote></details>\n\n';
    }

    // Add info section
    if (grouped.info.length > 0) {
      output += `<details>\n<summary>ℹ️ Info comments (${grouped.info.length})</summary><blockquote>\n\n`;
      output += grouped.info.map(f => ConversationalFeedback.formatFinding(f)).join('\n\n');
      output += '\n\n</blockquote></details>\n\n';
    }

    // Add outside-diff section
    const outsideDiffSection = ConversationalFeedback.formatOutsideDiffSection(outsideDiffComments);
    if (outsideDiffSection) {
      output += outsideDiffSection;
    }

    return output.trim();
  }
}

function createFinding(severity, location, title) {
  const cleanLocation = location.replace(/\s*\(outside diff\)\s*/gi, '').trim();
  const cleanTitle = title.replace(/\s*\(outside diff\)\s*/gi, '').trim();

  return {
    severity,
    location: cleanLocation,
    title: cleanTitle || cleanLocation,
    isOutsideDiff: location.includes('(outside diff)') || title.includes('(outside diff)'),
    problem: '',
    impact: '',
    fix: '',
    prompt: ''
  };
}

function parseBracketedFindingHeading(line) {
  const severityMatch = line.match(/^(?:[•*-]\s*)?#+\s*\[(BLOCKER|CRITICAL|Major|Minor|Info)\]\s+(.+?)(?:\s+-\s+(.+))?$/i);
  if (!severityMatch) {
    return null;
  }

  const severity = normalizeSeverity(severityMatch[1]);
  const location = severityMatch[2];
  const title = severityMatch[3] || location;
  return createFinding(severity, location, title);
}

function parseSeverityBanner(line) {
  const match = line.match(/^#{1,6}\s+(BLOCKER|CRITICAL|MAJOR|MINOR|INFO)\s*$/i);
  return match ? normalizeSeverity(match[1]) : null;
}

function parseContextualFindingHeading(line, severity) {
  const boldTitleMatch = line.match(/^\*{2}(?!Problem:|Impact:|Suggested fix:|Prompt for AI Agents:)(.+?)\*{2}$/i);
  if (boldTitleMatch) {
    return createFinding(severity, '', boldTitleMatch[1]);
  }

  const headingMatch = line.match(/^#{1,6}\s+(.+)$/);
  if (!headingMatch) {
    return null;
  }

  let content = headingMatch[1].trim();
  if (!content || /^Chunk\s+\d+\/\d+$/i.test(content) || content.startsWith('[')) {
    return null;
  }

  content = content.replace(/^(BLOCKER|CRITICAL|MAJOR|MINOR|INFO):\s+/i, '');
  const dividerIndex = content.indexOf(' - ');
  if (dividerIndex === -1) {
    return createFinding(severity, '', content);
  }

  const location = content.slice(0, dividerIndex).trim();
  const title = content.slice(dividerIndex + 3).trim();
  return createFinding(severity, location, title);
}

function isNarrativeFiller(line) {
  return /^(?:Here is the review|Here is my review|Here are my findings|Thanks for the opportunity|Overall,|Great work on this PR|Keep up the good work|Next steps:?)/i.test(line);
}

// Normalizes severity labels to a standard format
function normalizeSeverity(severity) {
  const normalized = severity.toUpperCase();
  if (normalized === 'BLOCKER') return 'critical';
  if (normalized === 'CRITICAL') return 'critical';
  if (normalized === 'MAJOR') return 'major';
  if (normalized === 'MINOR') return 'minor';
  if (normalized === 'INFO') return 'info';
  return 'info';
}

module.exports = ConversationalFeedback;


/***/ }),

/***/ 9161:
/***/ ((module, __unused_webpack_exports, __nccwpck_require__) => {


const fs = __nccwpck_require__(9896);
const path = __nccwpck_require__(6928);

// FeedbackLearning: Tracks user responses to suggestions and adapts future reviews
// Stores preferences per repo/team in .zai-feedback.json in project root
class FeedbackLearning {
  constructor(repoId) {
    this.repoId = repoId;
    this.dataFile = path.resolve(process.cwd(), '.zai-feedback.json');
    this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.dataFile)) {
        const raw = fs.readFileSync(this.dataFile, 'utf8');
        this.data = JSON.parse(raw);
      } else {
        this.data = {};
      }
    } catch (e) {
      this.data = {};
    }
    if (!this.data[this.repoId]) this.data[this.repoId] = { accepted: {}, rejected: {} };
  }

  _save() {
    fs.writeFileSync(this.dataFile, JSON.stringify(this.data, null, 2));
  }

  recordFeedback(suggestionId, accepted) {
    if (!suggestionId) return;
    const pref = this.data[this.repoId];
    if (accepted) {
      pref.accepted[suggestionId] = (pref.accepted[suggestionId] || 0) + 1;
      delete pref.rejected[suggestionId];
    } else {
      pref.rejected[suggestionId] = (pref.rejected[suggestionId] || 0) + 1;
      delete pref.accepted[suggestionId];
    }
    this._save();
  }

  getPreference(suggestionId) {
    const pref = this.data[this.repoId];
    if (pref.accepted[suggestionId]) return 'accepted';
    if (pref.rejected[suggestionId]) return 'rejected';
    return null;
  }

  // Optionally: adapt suggestions based on feedback
  adaptSuggestions(suggestions) {
    return suggestions.filter(s => this.getPreference(s.id) !== 'rejected');
  }

  static learnFromFeedback(repoId, suggestionId, accepted) {
    const learner = new FeedbackLearning(repoId);
    learner.recordFeedback(suggestionId, accepted);
  }

  static adapt(repoId, suggestions) {
    const learner = new FeedbackLearning(repoId);
    return learner.adaptSuggestions(suggestions);
  }
}

module.exports = FeedbackLearning;


/***/ }),

/***/ 9829:
/***/ ((module, __unused_webpack_exports, __nccwpck_require__) => {

// Handles inline suggestion logic for code review

const { findSimilarThread } = __nccwpck_require__(8943);

class InlineSuggestion {
  static buildComments(suggestions) {
    return (suggestions || [])
      .filter(s => s.suggestion && Number.isInteger(s.line) && s.line > 0)
      .map(s => ({
        path: s.path,
        body: `${s.body}\n\`\`\`suggestion\n${s.suggestion}\n\`\`\``,
        line: s.line,
        side: s.side || 'RIGHT',
      }));
  }

  static isValidationError(err) {
    return err?.status === 422 || /validation/i.test(err?.message || '');
  }

  /**
   * Posts actionable, line-specific suggestions as a GitHub review
   * @param {object} octokit - Authenticated Octokit instance
   * @param {object} params
   *   owner: repo owner
   *   repo: repo name
   *   pullNumber: PR number
   *   suggestions: Array<{ path, body, line, side, suggestion }>
   *   existingThreads: optional Map of existing comment threads for threading support
   *   headSha: optional commit SHA for new comments
   *   threadSimilarityThreshold: optional similarity threshold for thread matching (default: 0.6)
   */
  static async postSuggestions(octokit, { owner, repo, pullNumber, suggestions, existingThreads = null, headSha = null, threadSimilarityThreshold = 0.6 }) {
    const comments = InlineSuggestion.buildComments(suggestions);

    if (comments.length === 0) {
      return 0;
    }

    // If existingThreads provided, skip bulk post and go straight to individual with threading
    if (existingThreads && existingThreads.size > 0) {
      // Post individually with threading support
      let postedCount = 0;
      const repliedCommentIds = new Set();
      for (const comment of comments) {
        try {
          const key = `${comment.path}:${comment.line}`;
          const existing = existingThreads.get(key);
          let existingComment = null;

          if (existing && existing.length > 0) {
            // Use similarity matching to find the best thread
            const suggestionObj = {
              path: comment.path,
              line: comment.line,
              body: comment.body.replace(/\n```suggestion[\s\S]*$/, ''),
            };
            existingComment = findSimilarThread(existingThreads, suggestionObj, threadSimilarityThreshold);
            if (existingComment && repliedCommentIds.has(existingComment.id)) {
              existingComment = null;
            }
          }

          if (existingComment && headSha) {
            // Reply to existing thread
            try {
              await octokit.rest.pulls.createReplyForReviewComment({
                owner,
                repo,
                pull_number: pullNumber,
                comment_id: existingComment.id,
                body: `Additional context: ${comment.body}`,
              });
              repliedCommentIds.add(existingComment.id);
              postedCount++;
            } catch (replyErr) {
              // Fall back to new comment if reply fails
              await octokit.rest.pulls.createReview({
                owner,
                repo,
                pull_number: pullNumber,
                event: 'COMMENT',
                comments: [comment],
              });
              postedCount++;
            }
          } else {
            // Post as new comment
            await octokit.rest.pulls.createReview({
              owner,
              repo,
              pull_number: pullNumber,
              event: 'COMMENT',
              comments: [comment],
            });
            postedCount++;
          }
        } catch (err) {
          if (!InlineSuggestion.isValidationError(err)) {
            throw err;
          }
        }
      }
      return postedCount;
    }

    // Try bulk post first (for performance when no threading)
    try {
      await octokit.rest.pulls.createReview({
        owner,
        repo,
        pull_number: pullNumber,
        event: 'COMMENT',
        comments,
      });
      return comments.length;
    } catch (err) {
      if (comments.length === 1 || !InlineSuggestion.isValidationError(err)) {
        throw err;
      }
    }

    // Fall back to individual posting
    let postedCount = 0;
    for (const comment of comments) {
      try {
        await octokit.rest.pulls.createReview({
          owner,
          repo,
          pull_number: pullNumber,
          event: 'COMMENT',
          comments: [comment],
        });
        postedCount++;
      } catch (err) {
        if (!InlineSuggestion.isValidationError(err)) {
          throw err;
        }
      }
    }

    return postedCount;
  }
}

module.exports = InlineSuggestion;


/***/ }),

/***/ 2162:
/***/ ((module, __unused_webpack_exports, __nccwpck_require__) => {

const SecurityCheck = __nccwpck_require__(7432);

// Routes each review chunk to a deep or fast model tier, and decides which
// fast-reviewed chunks get re-reviewed by the deep model.
//
// The two mechanisms are deliberately layered:
// - Up-front routing is path-based only. Paths that carry security or
//   supply-chain weight (CI plumbing, manifests, auth/crypto, shell scripts,
//   key material) go straight to the deep model.
// - Escalation is the second pass. A fast-reviewed chunk is re-reviewed by the
//   deep model when the static security patterns trip on its diff or the fast
//   review itself flags a security issue, so both models see risky code while
//   cost stays proportional to risk.

const MODEL_LABEL_PREFIX = 'zai-model:';
const MODEL_TIERS = new Set(['deep', 'fast']);
const LABEL_TIER_ALIASES = { flash: 'fast' };

// Whole-path rules. Order matters only for the logged reason.
const DEEP_PATH_RULES = [
  { pattern: /^\.(?:github|forgejo)\//i, reason: 'CI/automation configuration' },
  { pattern: /(^|\/)(scripts?|bin|tools?|ci|deploy|infra|terraform|k8s|helm|packaging)\//i, reason: 'automation or deployment path' },
  { pattern: /\.(sh|bash|zsh|ps1|bat|cmd)$/i, reason: 'shell script' },
  { pattern: /\.(pem|key|keystore|jks|p12|pfx|crt|cer|der|gpg|asc)$/i, reason: 'key or certificate material' },
  { pattern: /(^|\/)\.env(\.|$)/i, reason: 'environment file' },
  {
    pattern: /(^|\/)(dockerfile[^/]*|docker-compose[^/]*\.ya?ml|makefile|cmakelists\.txt|id_rsa[^/]*|id_ed25519[^/]*|authorized_keys|known_hosts|codeowners|dependabot\.ya?ml)$/i,
    reason: 'build, container, or access-control file',
  },
  {
    pattern: /(^|\/)(package\.json|pubspec\.yaml|cargo\.toml|go\.mod|go\.sum|requirements[^/]*\.txt|pipfile(\.lock)?|gemfile(\.lock)?|podfile(\.lock)?|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|gradle\.properties|gradle-wrapper\.properties|proguard-rules\.pro|androidmanifest\.xml|analysis_options\.yaml|packages\.config|\.npmrc|\.yarnrc)$/i,
    reason: 'manifest or build configuration',
  },
];

// Path components whose names carry security weight. Matched on individual
// path segments so `src/session/store.js` and `auth/token.dart` route deep
// while `design/assignments.md` does not.
const DEEP_SEGMENT_PATTERN =
  /(^|[^a-z])(auth|oauth|jwt|crypto|crypt|tls|ssl|cert|certificate|keystore|keychain|keyring|sign|signing|secret|credential|token|password|passwd|permission|security|vault|encrypt|decrypt|session|payment|billing|invoice)([^a-z]|$)/i;

// Security signals in a fast review's own output that promote the chunk to a
// deep re-review. Over-matching only costs one extra request, so this errs
// toward escalation.
const ESCALATION_KEYWORD_PATTERN =
  /\b(vulnerab\w*|exploit\w*|injection\b|insecure\b|xss\b|csrf\b|ssrf\b|rce\b|xxe\b|remote code execution|sql injection|command injection|path traversal|directory traversal|hardcoded (secret|password|credential|key|token)|api[_ -]?key|secret key|credentials?\b|token leak|cleartext|plaintext (password|secret|token|key)|privilege escalation|unauthorized access|auth(entication|orization)? bypass|unsanitized|unescaped|insecure deserializ\w*|man[- ]in[- ]the[- ]middle|\bmitm\b|weak crypto\w*|insecure random|predictable (token|secret|id)|md5|sha-?1\b|buffer overflow|out-of-bounds|use-after-free|integer overflow|race condition|toctou|open redirect|header injection|prototype pollution|reentrancy|supply[- ]chain)/i;

function normalizeLabelNames(labels = []) {
  return labels
    .map(label => (typeof label === 'string' ? label : label?.name))
    .filter(Boolean)
    .map(label => label.trim().toLowerCase());
}

// Parses zai-model:deep / zai-model:flash PR labels into a whole-PR tier
// override, mirroring resolveReviewMode's zai-review:* convention. Conflicting
// labels resolve to the deeper review.
function resolveModelRoute(labels = []) {
  const labelTiers = new Set(
    normalizeLabelNames(labels)
      .filter(label => label.startsWith(MODEL_LABEL_PREFIX))
      .map(label => label.slice(MODEL_LABEL_PREFIX.length))
      .map(tier => LABEL_TIER_ALIASES[tier] || tier)
      .filter(tier => MODEL_TIERS.has(tier))
  );
  const tier = labelTiers.has('deep') ? 'deep' : labelTiers.has('fast') ? 'fast' : null;
  return { tier, labelTiers: [...labelTiers] };
}

function deepPathReason(filename) {
  for (const rule of DEEP_PATH_RULES) {
    if (rule.pattern.test(filename)) {
      return rule.reason;
    }
  }

  const securitySegment = filename
    .split('/')
    .find(segment => DEEP_SEGMENT_PATTERN.test(segment));
  if (securitySegment) {
    return `security-sensitive path segment "${securitySegment}"`;
  }

  return '';
}

// Classifies one chunk by file paths only. Diff content is checked later by
// the escalation pass, so pattern-tripping chunks are seen by both models.
function classifyChunk(files = []) {
  const reasons = [];
  for (const file of files) {
    const filename = file?.filename || '';
    if (!filename) continue;
    const reason = deepPathReason(filename);
    if (reason) {
      reasons.push(`${filename} (${reason})`);
    }
  }
  return { tier: reasons.length > 0 ? 'deep' : 'fast', reasons };
}

// Decides whether a chunk the fast model already reviewed should be
// re-reviewed by the deep model: static security findings on the chunk's diff,
// or security language in the fast review's own findings.
function needsDeepReview(files = [], rawReview = '', customPatterns = []) {
  const reasons = [];

  const findings = SecurityCheck.checkSecurity(files, customPatterns);
  if (findings.length > 0) {
    reasons.push(`${findings.length} static security finding(s)`);
  }

  if (ESCALATION_KEYWORD_PATTERN.test(rawReview || '')) {
    reasons.push('security issue flagged in fast review findings');
  }

  return { escalate: reasons.length > 0, reasons };
}

module.exports = {
  MODEL_LABEL_PREFIX,
  resolveModelRoute,
  classifyChunk,
  needsDeepReview,
  DEEP_PATH_RULES,
  DEEP_SEGMENT_PATTERN,
  ESCALATION_KEYWORD_PATTERN,
};


/***/ }),

/***/ 5742:
/***/ ((module) => {

const REVIEW_MODES = new Set(['full', 'incremental', 'hybrid']);
const REVIEW_STATE_PREFIX = '<!-- zai-code-review-state:';
const REVIEW_STATE_PATTERN = /<!-- zai-code-review-state:(\{[^\n]*\}) -->/;
const MODE_LABEL_PREFIX = 'zai-review:';

function normalizeReviewMode(value, fallback = 'full') {
  const normalized = String(value || fallback).trim().toLowerCase();
  return REVIEW_MODES.has(normalized) ? normalized : fallback;
}

function resolveReviewMode(configuredMode, labels = []) {
  const configured = normalizeReviewMode(configuredMode);
  const labelModes = new Set(
    labels
      .map(label => typeof label === 'string' ? label : label?.name)
      .filter(Boolean)
      .map(label => label.trim().toLowerCase())
      .filter(label => label.startsWith(MODE_LABEL_PREFIX))
      .map(label => label.slice(MODE_LABEL_PREFIX.length))
      .filter(mode => REVIEW_MODES.has(mode))
  );

  if (labelModes.size === 0) {
    return { mode: configured, configured, labelModes: [] };
  }

  // Prefer the safest/widest scope when conflicting labels are present.
  const mode = ['full', 'hybrid', 'incremental'].find(candidate => labelModes.has(candidate));
  return { mode, configured, labelModes: [...labelModes] };
}

function parseReviewState(body) {
  if (typeof body !== 'string') return null;
  const match = body.match(REVIEW_STATE_PATTERN);
  if (!match) return null;

  try {
    const state = JSON.parse(match[1]);
    if (
      state?.version !== 1
      || !/^[0-9a-f]{40}$/i.test(state.lastReviewedSha || '')
      || !Number.isInteger(state.auditCursor)
      || state.auditCursor < 0
    ) {
      return null;
    }
    if (state.lastFullReviewSha && !/^[0-9a-f]{40}$/i.test(state.lastFullReviewSha)) {
      return null;
    }
    return {
      version: 1,
      lastReviewedSha: state.lastReviewedSha.toLowerCase(),
      lastFullReviewSha: state.lastFullReviewSha?.toLowerCase() || '',
      auditCursor: state.auditCursor,
      mode: normalizeReviewMode(state.mode),
    };
  } catch {
    return null;
  }
}

function buildReviewStateMarker(state) {
  if (!state) return '';
  const normalized = {
    version: 1,
    lastReviewedSha: state.lastReviewedSha,
    lastFullReviewSha: state.lastFullReviewSha || '',
    auditCursor: state.auditCursor || 0,
    mode: normalizeReviewMode(state.mode),
  };
  return `${REVIEW_STATE_PREFIX}${JSON.stringify(normalized)} -->`;
}

function splitPatch(patch, maxChars) {
  const parts = [];
  let offset = 0;
  while (offset < patch.length) {
    let end = Math.min(offset + maxChars, patch.length);
    if (end < patch.length) {
      const newline = patch.lastIndexOf('\n', end);
      if (newline > offset + Math.floor(maxChars / 2)) end = newline + 1;
    }
    parts.push(patch.slice(offset, end));
    offset = end;
  }
  return parts;
}

function buildAuditSections(fullFiles, deltaFiles, maxChars) {
  if (!Number.isInteger(maxChars) || maxChars <= 0) return [];
  const deltaPaths = new Set(deltaFiles.map(file => file.filename));
  return fullFiles
    .filter(file => file.patch && !deltaPaths.has(file.filename))
    .flatMap(file => {
      const parts = splitPatch(file.patch, maxChars);
      return parts.map((patch, index) => ({
        ...file,
        patch,
        reviewScope: 'audit',
        splitPart: parts.length > 1 ? index + 1 : file.splitPart,
        splitTotal: parts.length > 1 ? parts.length : file.splitTotal,
        originalPatchLength: parts.length > 1 ? file.patch.length : file.originalPatchLength,
      }));
    });
}

function selectRotatingAuditFiles(fullFiles, deltaFiles, maxChars, cursor = 0) {
  const sections = buildAuditSections(fullFiles, deltaFiles, maxChars);
  if (sections.length === 0) {
    return { files: [], nextCursor: 0, totalSections: 0, startCursor: 0 };
  }

  const startCursor = cursor % sections.length;
  const files = [];
  let usedChars = 0;
  let consumed = 0;
  for (let index = startCursor; index < sections.length; index++) {
    const section = sections[index];
    const chars = section.patch.length;
    if (files.length > 0 && usedChars + chars > maxChars) break;
    files.push(section);
    usedChars += chars;
    consumed++;
  }

  return {
    files,
    nextCursor: (startCursor + consumed) % sections.length,
    totalSections: sections.length,
    startCursor,
  };
}

function buildScopeNotice(scope) {
  const head = scope.headSha?.slice(0, 7) || 'unknown';
  if (scope.actualMode === 'full') {
    const reason = scope.reason ? ` ${scope.reason}` : '';
    return `> [!NOTE]\n> Review scope: **full PR** at \`${head}\`.${reason}`;
  }

  const previous = scope.previousSha?.slice(0, 7) || 'unknown';
  if (scope.actualMode === 'incremental') {
    return `> [!NOTE]\n> Review scope: **incremental**, changes from \`${previous}\` to \`${head}\` (${scope.deltaFileCount} file(s)).`;
  }

  return [
    '> [!NOTE]',
    `> Review scope: **hybrid**, changes from \`${previous}\` to \`${head}\` (${scope.deltaFileCount} file(s))`,
    `> plus ${scope.auditFileCount} rotating unchanged PR section(s).`,
  ].join('\n');
}

module.exports = {
  normalizeReviewMode,
  resolveReviewMode,
  parseReviewState,
  buildReviewStateMarker,
  selectRotatingAuditFiles,
  buildScopeNotice,
};


/***/ }),

/***/ 7432:
/***/ ((module, __unused_webpack_exports, __nccwpck_require__) => {

const fs = __nccwpck_require__(9896);
const path = __nccwpck_require__(6928);

// Handles security check logic for code review
class SecurityCheck {
  /**
   * Loads custom security patterns from .zai-review.yaml configuration file
   * @param {string} workspaceRoot - Root directory to search for config file
   * @returns {Array} Array of custom pattern objects: { pattern, message, severity }
   */
  static loadCustomPatterns(workspaceRoot) {
    const configPath = path.join(workspaceRoot, '.zai-review.yaml');
    
    if (!fs.existsSync(configPath)) {
      return [];
    }

    try {
      const configContent = fs.readFileSync(configPath, 'utf8');
      const patterns = SecurityCheck.parseYamlSecurityPatterns(configContent);
      return patterns || [];
    } catch (err) {
      // Fail silently if config file cannot be read or parsed
      // This ensures the action continues with built-in patterns only
      return [];
    }
  }

  /**
   * Simple YAML parser for security_patterns section
   * @param {string} yamlContent - Raw YAML content
   * @returns {Array|null} Parsed patterns array or null if not found
   * @private
   */
  static parseYamlSecurityPatterns(yamlContent) {
    if (!yamlContent || typeof yamlContent !== 'string') {
      return null;
    }

    const lines = yamlContent.split('\n');
    const patterns = [];
    let inSecurityPatterns = false;
    let currentItem = null;

    for (const line of lines) {
      // Check for security_patterns section
      if (/^security_patterns:\s*$/.test(line.trim())) {
        inSecurityPatterns = true;
        continue;
      }

      if (!inSecurityPatterns) continue;

      // Check for end of section (new top-level key)
      if (/^[a-z_]+:\s*$/.test(line.trim()) && !line.startsWith(' ')) {
        if (currentItem) {
          patterns.push(currentItem);
          currentItem = null;
        }
        inSecurityPatterns = false;
        continue;
      }

      // Parse list item start (- pattern: ...)
      const patternMatch = line.match(/^\s*-\s*pattern:\s*(.+?)\s*$/);
      if (patternMatch) {
        if (currentItem) {
          patterns.push(currentItem);
        }
        currentItem = {
          pattern: patternMatch[1].replace(/^['"]|['"]$/g, ''),
          message: '',
          severity: 'medium',
        };
        continue;
      }

      // Parse message field
      const messageMatch = line.match(/^\s*message:\s*(.+?)\s*$/);
      if (messageMatch && currentItem) {
        currentItem.message = messageMatch[1].replace(/^['"]|['"]$/g, '');
        continue;
      }

      // Parse severity field
      const severityMatch = line.match(/^\s*severity:\s*(.+?)\s*$/);
      if (severityMatch && currentItem) {
        currentItem.severity = SecurityCheck.categorizeSeverity(severityMatch[1]);
        continue;
      }
    }

    // Don't forget the last item
    if (currentItem) {
      patterns.push(currentItem);
    }

    return patterns.length > 0 ? patterns : null;
  }

  /**
   * Maps severity labels to standard severity levels
   * @param {string} severity - Raw severity string from config
   * @returns {string} Normalized severity: 'high', 'medium', or 'low'
   * @private
   */
  static categorizeSeverity(severity) {
    if (!severity) return 'medium';
    
    const normalized = severity.toLowerCase().trim();
    
    // Map various severity labels to standard levels
    if (['critical', 'blocker', 'high', 'error'].includes(normalized)) {
      return 'high';
    }
    if (['major', 'medium', 'warning', 'warn'].includes(normalized)) {
      return 'medium';
    }
    if (['minor', 'low', 'info', 'information'].includes(normalized)) {
      return 'low';
    }
    
    return 'medium';
  }

  /**
   * Runs static analysis and best-practice checks on diffs
   * @param {Array} files - PR files (with patch, filename, status)
   * @param {Array} customPatterns - Optional array of custom pattern objects
   * @returns {Array} Array of security findings: { path, line, message, severity }
   */
  static checkSecurity(files, customPatterns = []) {
    const findings = [];
    if (!Array.isArray(files)) return findings;

    // Combine built-in and custom patterns
    const allPatterns = [...SecurityCheck.getBuiltInPatterns(), ...customPatterns];

    for (const file of files) {
      if (!file.patch || !file.filename) continue;
      const lines = file.patch.split('\n');
      let lineNum = 0;
      for (const line of lines) {
        // Parse diff hunk headers to get actual file line numbers
        const hunkMatch = line.match(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)/);
        if (hunkMatch) {
          lineNum = parseInt(hunkMatch[1], 10) - 1;
          continue;
        }

        // Track line numbers for context and added lines (not removed)
        if (!line.startsWith('-')) {
          lineNum++;
        }

        // Only analyze added lines
        if (!line.startsWith('+') || line.startsWith('+++')) continue;
        const code = line.slice(1);

        // Check against all patterns
        for (const patternConfig of allPatterns) {
          try {
            const regex = new RegExp(patternConfig.pattern, 'i');
            if (regex.test(code)) {
              findings.push({
                path: file.filename,
                line: lineNum,
                message: patternConfig.message,
                severity: patternConfig.severity,
              });
              // Only report first matching pattern per line
              break;
            }
          } catch (regexErr) {
            // Skip invalid regex patterns silently
          }
        }
      }
    }
    return findings;
  }

  /**
   * Returns built-in security patterns
   * @returns {Array} Array of built-in pattern objects
   * @private
   */
  static getBuiltInPatterns() {
    return [
      {
        pattern: '([\'"]?api[_-]?key[\'"]?\\s*[:=]\\s*[\'"][A-Za-z0-9\\-_]{16,}[\'"]|[\'"]?secret[\'"]?\\s*[:=]\\s*[\'"][A-Za-z0-9\\-_]{8,}[\'"])',
        message: 'Possible hardcoded secret or API key.',
        severity: 'high',
      },
      {
        pattern: '\\beval\\s*\\(',
        message: 'Use of eval() detected. This is unsafe and should be avoided.',
        severity: 'high',
      },
      {
        pattern: 'password\\s*[:=]\\s*[\'"][^\'"]{0,7}[\'"]',
        message: 'Possible weak or hardcoded password.',
        severity: 'high',
      },
      {
        pattern: 'eslint-disable|tslint:disable|security-disable',
        message: 'Lint or security checks disabled in code.',
        severity: 'medium',
      },
      {
        pattern: '\\b(require\\([\'"]child_process[\'"]\\)|exec\\s*\\(|new Function\\s*\\()',
        message: 'Dangerous function usage (exec, Function constructor, child_process).',
        severity: 'high',
      },
    ];
  }
}

module.exports = SecurityCheck;
module.exports.loadCustomPatterns = SecurityCheck.loadCustomPatterns;
module.exports.parseYamlSecurityPatterns = SecurityCheck.parseYamlSecurityPatterns;
module.exports.categorizeSeverity = SecurityCheck.categorizeSeverity;


/***/ }),

/***/ 8943:
/***/ ((module) => {

function calculateSimilarity(str1, str2) {
  const words1 = new Set(str1.split(/\s+/).filter(w => w.length > 0));
  const words2 = new Set(str2.split(/\s+/).filter(w => w.length > 0));
  const intersection = [...words1].filter(w => words2.has(w));
  const union = new Set([...words1, ...words2]);
  return union.size === 0 ? 0 : intersection.length / union.size;
}

function findSimilarThread(threads, suggestion, threshold = 0.6) {
  const key = `${suggestion.path}:${suggestion.line}`;
  const existing = threads.get(key);

  if (!existing || existing.length === 0) {
    return null;
  }

  for (const comment of existing) {
    const commentBody = (comment.body || '').replace(/\n```suggestion[\s\S]*$/, '');
    const similarity = calculateSimilarity(
      suggestion.body.toLowerCase(),
      commentBody.toLowerCase()
    );
    if (similarity > threshold) {
      return comment;
    }
  }
  return null;
}

module.exports = {
  calculateSimilarity,
  findSimilarThread,
};


/***/ }),

/***/ 2613:
/***/ ((module) => {

"use strict";
module.exports = require("assert");

/***/ }),

/***/ 5317:
/***/ ((module) => {

"use strict";
module.exports = require("child_process");

/***/ }),

/***/ 6982:
/***/ ((module) => {

"use strict";
module.exports = require("crypto");

/***/ }),

/***/ 4434:
/***/ ((module) => {

"use strict";
module.exports = require("events");

/***/ }),

/***/ 9896:
/***/ ((module) => {

"use strict";
module.exports = require("fs");

/***/ }),

/***/ 8611:
/***/ ((module) => {

"use strict";
module.exports = require("http");

/***/ }),

/***/ 5692:
/***/ ((module) => {

"use strict";
module.exports = require("https");

/***/ }),

/***/ 9278:
/***/ ((module) => {

"use strict";
module.exports = require("net");

/***/ }),

/***/ 4589:
/***/ ((module) => {

"use strict";
module.exports = require("node:assert");

/***/ }),

/***/ 6698:
/***/ ((module) => {

"use strict";
module.exports = require("node:async_hooks");

/***/ }),

/***/ 4573:
/***/ ((module) => {

"use strict";
module.exports = require("node:buffer");

/***/ }),

/***/ 7540:
/***/ ((module) => {

"use strict";
module.exports = require("node:console");

/***/ }),

/***/ 7598:
/***/ ((module) => {

"use strict";
module.exports = require("node:crypto");

/***/ }),

/***/ 3053:
/***/ ((module) => {

"use strict";
module.exports = require("node:diagnostics_channel");

/***/ }),

/***/ 610:
/***/ ((module) => {

"use strict";
module.exports = require("node:dns");

/***/ }),

/***/ 8474:
/***/ ((module) => {

"use strict";
module.exports = require("node:events");

/***/ }),

/***/ 7067:
/***/ ((module) => {

"use strict";
module.exports = require("node:http");

/***/ }),

/***/ 2467:
/***/ ((module) => {

"use strict";
module.exports = require("node:http2");

/***/ }),

/***/ 7030:
/***/ ((module) => {

"use strict";
module.exports = require("node:net");

/***/ }),

/***/ 643:
/***/ ((module) => {

"use strict";
module.exports = require("node:perf_hooks");

/***/ }),

/***/ 1792:
/***/ ((module) => {

"use strict";
module.exports = require("node:querystring");

/***/ }),

/***/ 7075:
/***/ ((module) => {

"use strict";
module.exports = require("node:stream");

/***/ }),

/***/ 1692:
/***/ ((module) => {

"use strict";
module.exports = require("node:tls");

/***/ }),

/***/ 3136:
/***/ ((module) => {

"use strict";
module.exports = require("node:url");

/***/ }),

/***/ 7975:
/***/ ((module) => {

"use strict";
module.exports = require("node:util");

/***/ }),

/***/ 3429:
/***/ ((module) => {

"use strict";
module.exports = require("node:util/types");

/***/ }),

/***/ 5919:
/***/ ((module) => {

"use strict";
module.exports = require("node:worker_threads");

/***/ }),

/***/ 8522:
/***/ ((module) => {

"use strict";
module.exports = require("node:zlib");

/***/ }),

/***/ 857:
/***/ ((module) => {

"use strict";
module.exports = require("os");

/***/ }),

/***/ 6928:
/***/ ((module) => {

"use strict";
module.exports = require("path");

/***/ }),

/***/ 3193:
/***/ ((module) => {

"use strict";
module.exports = require("string_decoder");

/***/ }),

/***/ 3557:
/***/ ((module) => {

"use strict";
module.exports = require("timers");

/***/ }),

/***/ 4756:
/***/ ((module) => {

"use strict";
module.exports = require("tls");

/***/ }),

/***/ 9023:
/***/ ((module) => {

"use strict";
module.exports = require("util");

/***/ })

/******/ 	});
/************************************************************************/
/******/ 	// The module cache
/******/ 	var __webpack_module_cache__ = {};
/******/ 	
/******/ 	// The require function
/******/ 	function __nccwpck_require__(moduleId) {
/******/ 		// Check if module is in cache
/******/ 		var cachedModule = __webpack_module_cache__[moduleId];
/******/ 		if (cachedModule !== undefined) {
/******/ 			return cachedModule.exports;
/******/ 		}
/******/ 		// Create a new module (and put it into the cache)
/******/ 		var module = __webpack_module_cache__[moduleId] = {
/******/ 			id: moduleId,
/******/ 			loaded: false,
/******/ 			exports: {}
/******/ 		};
/******/ 	
/******/ 		// Execute the module function
/******/ 		var threw = true;
/******/ 		try {
/******/ 			__webpack_modules__[moduleId].call(module.exports, module, module.exports, __nccwpck_require__);
/******/ 			threw = false;
/******/ 		} finally {
/******/ 			if(threw) delete __webpack_module_cache__[moduleId];
/******/ 		}
/******/ 	
/******/ 		// Flag the module as loaded
/******/ 		module.loaded = true;
/******/ 	
/******/ 		// Return the exports of the module
/******/ 		return module.exports;
/******/ 	}
/******/ 	
/******/ 	// expose the modules object (__webpack_modules__)
/******/ 	__nccwpck_require__.m = __webpack_modules__;
/******/ 	
/******/ 	// expose the module cache
/******/ 	__nccwpck_require__.c = __webpack_module_cache__;
/******/ 	
/************************************************************************/
/******/ 	/* webpack/runtime/create fake namespace object */
/******/ 	(() => {
/******/ 		var getProto = Object.getPrototypeOf ? (obj) => (Object.getPrototypeOf(obj)) : (obj) => (obj.__proto__);
/******/ 		var leafPrototypes;
/******/ 		// create a fake namespace object
/******/ 		// mode & 1: value is a module id, require it
/******/ 		// mode & 2: merge all properties of value into the ns
/******/ 		// mode & 4: return value when already ns object
/******/ 		// mode & 16: return value when it's Promise-like
/******/ 		// mode & 8|1: behave like require
/******/ 		__nccwpck_require__.t = function(value, mode) {
/******/ 			if(mode & 1) value = this(value);
/******/ 			if(mode & 8) return value;
/******/ 			if(typeof value === 'object' && value) {
/******/ 				if((mode & 4) && value.__esModule) return value;
/******/ 				if((mode & 16) && typeof value.then === 'function') return value;
/******/ 			}
/******/ 			var ns = Object.create(null);
/******/ 			__nccwpck_require__.r(ns);
/******/ 			var def = {};
/******/ 			leafPrototypes = leafPrototypes || [null, getProto({}), getProto([]), getProto(getProto)];
/******/ 			for(var current = mode & 2 && value; typeof current == 'object' && !~leafPrototypes.indexOf(current); current = getProto(current)) {
/******/ 				Object.getOwnPropertyNames(current).forEach((key) => (def[key] = () => (value[key])));
/******/ 			}
/******/ 			def['default'] = () => (value);
/******/ 			__nccwpck_require__.d(ns, def);
/******/ 			return ns;
/******/ 		};
/******/ 	})();
/******/ 	
/******/ 	/* webpack/runtime/define property getters */
/******/ 	(() => {
/******/ 		// define getter functions for harmony exports
/******/ 		__nccwpck_require__.d = (exports, definition) => {
/******/ 			for(var key in definition) {
/******/ 				if(__nccwpck_require__.o(definition, key) && !__nccwpck_require__.o(exports, key)) {
/******/ 					Object.defineProperty(exports, key, { enumerable: true, get: definition[key] });
/******/ 				}
/******/ 			}
/******/ 		};
/******/ 	})();
/******/ 	
/******/ 	/* webpack/runtime/ensure chunk */
/******/ 	(() => {
/******/ 		__nccwpck_require__.f = {};
/******/ 		// This file contains only the entry chunk.
/******/ 		// The chunk loading function for additional chunks
/******/ 		__nccwpck_require__.e = (chunkId) => {
/******/ 			return Promise.all(Object.keys(__nccwpck_require__.f).reduce((promises, key) => {
/******/ 				__nccwpck_require__.f[key](chunkId, promises);
/******/ 				return promises;
/******/ 			}, []));
/******/ 		};
/******/ 	})();
/******/ 	
/******/ 	/* webpack/runtime/get javascript chunk filename */
/******/ 	(() => {
/******/ 		// This function allow to reference async chunks
/******/ 		__nccwpck_require__.u = (chunkId) => {
/******/ 			// return url for filenames based on template
/******/ 			return "" + chunkId + ".index.js";
/******/ 		};
/******/ 	})();
/******/ 	
/******/ 	/* webpack/runtime/hasOwnProperty shorthand */
/******/ 	(() => {
/******/ 		__nccwpck_require__.o = (obj, prop) => (Object.prototype.hasOwnProperty.call(obj, prop))
/******/ 	})();
/******/ 	
/******/ 	/* webpack/runtime/make namespace object */
/******/ 	(() => {
/******/ 		// define __esModule on exports
/******/ 		__nccwpck_require__.r = (exports) => {
/******/ 			if(typeof Symbol !== 'undefined' && Symbol.toStringTag) {
/******/ 				Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
/******/ 			}
/******/ 			Object.defineProperty(exports, '__esModule', { value: true });
/******/ 		};
/******/ 	})();
/******/ 	
/******/ 	/* webpack/runtime/node module decorator */
/******/ 	(() => {
/******/ 		__nccwpck_require__.nmd = (module) => {
/******/ 			module.paths = [];
/******/ 			if (!module.children) module.children = [];
/******/ 			return module;
/******/ 		};
/******/ 	})();
/******/ 	
/******/ 	/* webpack/runtime/compat */
/******/ 	
/******/ 	if (typeof __nccwpck_require__ !== 'undefined') __nccwpck_require__.ab = __dirname + "/";
/******/ 	
/******/ 	/* webpack/runtime/require chunk loading */
/******/ 	(() => {
/******/ 		// no baseURI
/******/ 		
/******/ 		// object to store loaded chunks
/******/ 		// "1" means "loaded", otherwise not loaded yet
/******/ 		var installedChunks = {
/******/ 			792: 1
/******/ 		};
/******/ 		
/******/ 		// no on chunks loaded
/******/ 		
/******/ 		var installChunk = (chunk) => {
/******/ 			var moreModules = chunk.modules, chunkIds = chunk.ids, runtime = chunk.runtime;
/******/ 			for(var moduleId in moreModules) {
/******/ 				if(__nccwpck_require__.o(moreModules, moduleId)) {
/******/ 					__nccwpck_require__.m[moduleId] = moreModules[moduleId];
/******/ 				}
/******/ 			}
/******/ 			if(runtime) runtime(__nccwpck_require__);
/******/ 			for(var i = 0; i < chunkIds.length; i++)
/******/ 				installedChunks[chunkIds[i]] = 1;
/******/ 		
/******/ 		};
/******/ 		
/******/ 		// require() chunk loading for javascript
/******/ 		__nccwpck_require__.f.require = (chunkId, promises) => {
/******/ 			// "1" is the signal for "already loaded"
/******/ 			if(!installedChunks[chunkId]) {
/******/ 				if(true) { // all chunks have JS
/******/ 					installChunk(require("./" + __nccwpck_require__.u(chunkId)));
/******/ 				} else installedChunks[chunkId] = 1;
/******/ 			}
/******/ 		};
/******/ 		
/******/ 		// no external install chunk
/******/ 		
/******/ 		// no HMR
/******/ 		
/******/ 		// no HMR manifest
/******/ 	})();
/******/ 	
/************************************************************************/
/******/ 	
/******/ 	// module cache are used so entry inlining is disabled
/******/ 	// startup
/******/ 	// Load entry module and return exports
/******/ 	var __webpack_exports__ = __nccwpck_require__(__nccwpck_require__.s = 5105);
/******/ 	module.exports = __webpack_exports__;
/******/ 	
/******/ })()
;