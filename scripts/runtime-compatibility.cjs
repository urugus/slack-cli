const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { test } = require('node:test');
const semver = require('semver');
const { LogLevel, WebClient, ErrorCode } = require('@slack/web-api');
const { FileOperations } = require('../dist/utils/slack-operations/file-operations');
const {
  MessageWriteOperations,
} = require('../dist/utils/slack-operations/message-write-operations');

test('published minimum Node.js version supports every production dependency', () => {
  const lock = require('../package-lock.json');
  const declared = require('../package.json').engines.node;
  assert.equal(lock.packages[''].engines.node, declared);
  const minimum = semver.minVersion(declared);
  assert.ok(minimum, 'The published Node.js requirement must be valid');
  for (const [name, dependency] of Object.entries(lock.packages)) {
    if (!name || dependency.dev || !dependency.engines?.node) continue;
    assert.ok(
      semver.satisfies(minimum, dependency.engines.node),
      `Published minimum ${minimum} does not support ${name}@${dependency.version}: ${dependency.engines.node}`
    );
  }
});

test('production dependency engines support the current Node.js runtime', () => {
  const lock = require('../package-lock.json');
  for (const [name, dependency] of Object.entries(lock.packages)) {
    if (!name || dependency.dev || !dependency.engines?.node) continue;
    assert.ok(
      semver.satisfies(process.versions.node, dependency.engines.node),
      `${name}@${dependency.version} requires Node.js ${dependency.engines.node}`
    );
  }
});

test('compiled CLI starts and exposes its version and command help', () => {
  const cli = join(__dirname, '..', 'dist', 'index.js');
  const env = { ...process.env, CI: '1', SLACK_CLI_DISABLE_UPDATE_NOTIFIER: '1' };
  assert.equal(
    execFileSync(process.execPath, [cli, '--version'], { env, encoding: 'utf8' }).trim(),
    require('../package.json').version
  );
  for (const args of [[], ['send'], ['history'], ['file', 'upload']]) {
    const output = execFileSync(process.execPath, [cli, ...args, '--help'], {
      env,
      encoding: 'utf8',
    });
    assert.match(output, /Usage:/);
  }
});

test('real Slack SDK preserves message, error and file upload behavior', async (t) => {
  const requests = [];
  let responseBody = { ok: true, ts: '123.456', channel: 'C123' };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk.toString();
    requests.push({ path: req.url, body, headers: req.headers });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/files.getUploadURLExternal') {
      res.end(JSON.stringify({ ok: true, file_id: 'F123', upload_url: `${baseUrl}upload` }));
    } else if (req.url === '/files.completeUploadExternal') {
      res.end(JSON.stringify({ ok: true, files: [{ id: 'F123', name: 'test.txt' }] }));
    } else if (req.url === '/upload') {
      res.end('OK');
    } else {
      res.end(JSON.stringify(responseBody));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/`;
  const client = new WebClient('synthetic-test-token', {
    slackApiUrl: baseUrl,
    retryConfig: { retries: 0 },
    logLevel: LogLevel.ERROR,
  });
  const messages = new MessageWriteOperations(client);
  const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: '*hello*' } }];
  const result = await messages.sendMessage('C123', 'hello', '123.000', blocks);
  assert.equal(result.ts, '123.456');
  const request = requests[0];
  assert.equal(request.path, '/chat.postMessage');
  assert.equal(request.headers.authorization, 'Bearer synthetic-test-token');
  const fields = new URLSearchParams(request.body);
  assert.equal(fields.get('channel'), 'C123');
  assert.equal(fields.get('thread_ts'), '123.000');
  assert.deepEqual(JSON.parse(fields.get('blocks')), blocks);

  responseBody = { ok: false, error: 'channel_not_found' };
  await assert.rejects(messages.sendMessage('C123', 'hello'), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.code, ErrorCode.PlatformError);
    assert.match(error.message, /channel_not_found/);
    return true;
  });

  const files = new FileOperations(client, { resolveChannelId: async () => 'C123' });
  await files.uploadFile({ channel: 'C123', content: 'file contents', filename: 'test.txt' });
  assert.match(
    requests.find((r) => r.path === '/upload').body,
    /(?:^|\r\n)file contents(?:\r\n|$)/
  );
  const completion = new URLSearchParams(
    requests.find((r) => r.path === '/files.completeUploadExternal').body
  );
  assert.equal(completion.get('channel_id'), 'C123');
  assert.equal(JSON.parse(completion.get('files'))[0].id, 'F123');
});

test('Slack SDK retries a response interrupted while reading its body', async (t) => {
  let attempts = 0;
  const server = createServer((_req, res) => {
    attempts += 1;
    if (attempts === 1) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100' });
      res.write('{"ok":');
      setTimeout(() => res.destroy(), 20);
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":true,"ts":"123.456","channel":"C123"}');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      })
  );
  const client = new WebClient('synthetic-test-token', {
    slackApiUrl: `http://127.0.0.1:${server.address().port}/`,
    logLevel: LogLevel.ERROR,
    retryConfig: { retries: 1, minTimeout: 1, maxTimeout: 1, factor: 1, randomize: false },
  });
  const result = await client.chat.postMessage({ channel: 'C123', text: 'test' });
  assert.equal(attempts, 2);
  assert.equal(result.ts, '123.456');
});

test('Slack SDK rejects redirects as HTTP errors without forwarding a token', async (t) => {
  let redirectRequests = 0;
  const server = createServer((req, res) => {
    if (req.url === '/chat.postMessage') {
      res.writeHead(302, { Location: '/redirect-target' });
    } else {
      redirectRequests += 1;
    }
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const client = new WebClient('synthetic-test-token', {
    slackApiUrl: `http://127.0.0.1:${server.address().port}/`,
    retryConfig: { retries: 0 },
    logLevel: LogLevel.ERROR,
  });
  await assert.rejects(client.chat.postMessage({ channel: 'C123', text: 'test' }), (error) => {
    assert.equal(error.code, ErrorCode.HTTPError);
    assert.equal(error.statusCode, 302);
    return true;
  });
  assert.equal(redirectRequests, 0);
});
