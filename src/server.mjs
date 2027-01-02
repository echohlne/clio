#!/usr/bin/env node
// clio 入口：解析参数 → 定下各来源的会话目录 → 启动只读服务。
// 用法: node src/server.mjs [--port 5173] [--host 127.0.0.1] [--root <Claude projects 目录>] [--open]
import path from 'node:path';
import { spawn } from 'node:child_process';
import { providers } from './providers/index.mjs';
import { startServer } from './core/http.mjs';

const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const port = Number(arg('--port', 5173));
const host = arg('--host', '127.0.0.1');

const roots = new Map(providers.map((p) => [p.id, p.root()]));
// --root 只覆盖主来源（注册表里的第一个，即 Claude）的目录；其他来源各用自己的默认目录
const override = arg('--root');
if (override) roots.set(providers[0].id, path.resolve(override));

const server = startServer({ providers, roots, port, host });

// --open：端口起来之后顺手把浏览器打开，省得再去找地址（双击 start.bat 走的就是这条路）
if (args.includes('--open')) {
  server.on('listening', () => {
    // 绑 0.0.0.0 / :: 时不能直接拿它当访问地址，换成本机回环
    const url = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${port}`;
    const [cmd, argv] = process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    try {
      spawn(cmd, argv, { stdio: 'ignore', detached: true }).unref();
      console.log(`已打开浏览器 ${url}`);
    } catch {
      console.log(`请手动打开 ${url}`);
    }
  });
}
