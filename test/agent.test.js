import { test } from 'node:test';
import assert from 'node:assert/strict';
import iconv from 'iconv-lite';
import { io as connect } from 'socket.io-client';
import { startAgent, decodeOutput } from '../agent.js';

// 標準入力をそのまま "echo:" 付きで返すだけの子プロセス(OS に依存しない)
const echoArgs = ['-e', "process.stdin.on('data', d => process.stdout.write('echo:' + d))"];

function start(options) {
  const agent = startAgent({ port: 0, ...options });
  const { port } = agent.server.address();
  return { agent, url: `http://localhost:${port}` };
}

function waitFor(socket, predicate) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), 5000);
    const seen = [];
    socket.on('publish', data => {
      seen.push(data.value);
      if (predicate(data.value)) {
        clearTimeout(timer);
        resolve(seen);
      }
    });
  });
}

test('decodeOutput: Windows では Shift_JIS を UTF-8 に変換する', () => {
  const sjis = iconv.encode('こんにちは', 'windows-31j');
  assert.equal(decodeOutput(sjis, 'win32'), 'こんにちは');
  assert.equal(decodeOutput(Buffer.from('hello'), 'linux'), 'hello');
});

test('HTTP で index.html と socket.io クライアントを返す', async () => {
  const { agent, url } = start({ command: process.execPath, args: echoArgs });
  try {
    const page = await fetch(url + '/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /CMDチャット/);
    const client = await fetch(url + '/socket.io/socket.io.js');
    assert.equal(client.status, 200);
  } finally {
    await agent.close();
  }
});

test('入力を子プロセスに渡し、出力をクライアントに返す', async () => {
  const { agent, url } = start({ command: process.execPath, args: echoArgs });
  const socket = connect(url, { transports: ['websocket'] });
  try {
    const started = waitFor(socket, v => v.includes('タスクが起動しました'));
    socket.emit('connected', 'テスト');
    await started;
    const echoed = waitFor(socket, v => v.includes('echo:hello'));
    socket.emit('publish', { value: 'hello' });
    const seen = await echoed;
    assert.ok(seen.includes('hello'));
  } finally {
    socket.close();
    await agent.close();
  }
});

test('コマンドが起動できなくてもエラーを返し、エージェントは落ちない', async () => {
  const { agent, url } = start({ command: 'no-such-command-for-agent-test' });
  const socket = connect(url, { transports: ['websocket'] });
  try {
    // connected より前の publish は無視される
    socket.emit('publish', { value: 'ignored' });
    const exited = waitFor(socket, v => v.startsWith('child process exited'));
    socket.emit('connected', 'テスト');
    const seen = await exited;
    assert.ok(seen.some(v => v.includes('ENOENT')));
  } finally {
    socket.close();
    await agent.close();
  }
});
