// 1.モジュールオブジェクトの初期化
import { execa } from 'execa';
import iconv from 'iconv-lite';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const indexHtmlPath = path.join(__dirname, 'index.html');

/**
 * 子プロセスの出力をクライアントに送る文字列に変換する
 * (Windows のコマンドプロンプトは Shift_JIS で出力するため変換する)
 * @param {Buffer} buffer 子プロセスの出力
 * @param {string} platform 実行中のプラットフォーム
 * @returns {string} 変換後の文字列
 */
export function decodeOutput(buffer, platform = process.platform) {
  if (platform === 'win32') {
    return iconv.decode(buffer, 'windows-31j');
  }
  return buffer.toString();
}

/**
 * エージェント(HTTP + socket.io サーバ)を起動する
 * @param {object} [options]
 * @param {number} [options.port] 待ち受けポート (0 で空きポート)
 * @param {string} [options.command] 起動するコマンド
 * @param {string[]} [options.args] コマンドの引数
 * @param {string} [options.cwd] コマンドの作業ディレクトリ
 * @returns {{server: http.Server, io: Server, close: () => Promise<void>}}
 */
export function startAgent({
  port = 2019,
  command = 'cmd',
  args = [],
  cwd = path.dirname(__dirname),
} = {}) {
  const server = http.createServer(function (req, res) {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    const output = fs.readFileSync(indexHtmlPath, 'utf-8');
    res.end(output);
  }).listen(port);
  const io = new Server(server);

  // ユーザ管理ハッシュ
  const userHash = {};

  console.log('path:' + cwd);

  // 2.イベントの定義
  io.on('connection', function (socket) {

    // 接続開始カスタムイベント(接続元ユーザを保存し、他ユーザへ通知)
    socket.on('connected', function (name) {
      userHash[socket.id] = { name: name };
      const child = userHash[socket.id]['childprocess'] = execa(command, args, {
        cwd: cwd,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: process.env,
        // 対話型で長時間動くため出力をメモリに貯めない
        buffer: false,
        // 終了コードは then で受け取る(未処理の reject でエージェントを落とさない)
        reject: false,
      });

      const msg = name + 'タスクが起動しました' + 'pid:' + child.pid;
      console.log('pid:' + child.pid);
      console.log('address:' + socket.handshake.address);
      console.log('remoteAddress:' + socket.request.socket.remoteAddress);

      socket.emit('publish', { value: msg });

      const forward = buffer => {
        const text = decodeOutput(buffer);
        console.log(text);
        socket.emit('publish', { value: text });
      };
      child.stdout.on('data', forward);
      child.stderr.on('data', forward);
      // 子プロセスが終了済みのときに書き込むと EPIPE になるので握りつぶす
      child.stdin.on('error', error => console.error(error));

      child.then(result => {
        console.log('Task exit', command, args, 'code:', result.exitCode, 'signal:', result.signal);
        if (result.failed && result.exitCode === undefined && !result.isTerminated) {
          // 起動に失敗した場合(コマンドが見つからない等)
          console.error(result.shortMessage);
          socket.emit('publish', { value: result.shortMessage });
        }
        const exitMsg = `child process exited with code ${result.exitCode}`;
        console.log(exitMsg);
        socket.emit('publish', { value: exitMsg });
      });
    });

    // メッセージ送信カスタムイベント
    socket.on('publish', function (data) {
      const user = userHash[socket.id];
      if (!user) {
        return;
      }
      const child = user['childprocess'];
      child.stdin.write(data.value + '\n');
      socket.emit('publish', { value: data.value });
    });

    // 接続終了組み込みイベント(接続元ユーザを削除し、他ユーザへ通知)
    socket.on('disconnect', function () {
      if (userHash[socket.id]) {
        const msg = userHash[socket.id]['name'] + 'が退出しました';
        const child = userHash[socket.id]['childprocess'];
        child.stdin.end();
        delete userHash[socket.id];
        io.sockets.emit('publish', { value: msg });
      }
    });
  });

  return {
    server,
    io,
    close: () => new Promise(resolve => {
      for (const user of Object.values(userHash)) {
        user.childprocess.kill();
      }
      io.close(() => resolve());
    }),
  };
}

// node agent.js で直接起動されたときだけサーバを立ち上げる
const samePath = (a, b) => process.platform === 'win32'
  ? a.toLowerCase() === b.toLowerCase()
  : a === b;
if (process.argv[1] && samePath(path.resolve(process.argv[1]), __filename)) {
  startAgent();
}
