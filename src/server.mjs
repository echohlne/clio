#!/usr/bin/env node
// clio 入口：解析参数 → 定下各来源的会话目录 → 启动只读服务。
// 用法: node src/server.mjs [--port 5173] [--host 127.0.0.1] [--root <Claude projects 目录>]
import path from 'node:path';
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

startServer({ providers, roots, port, host });
