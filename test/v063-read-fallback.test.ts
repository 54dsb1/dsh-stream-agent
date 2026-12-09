// test/v063-read-fallback.test.ts —— v0.6.3 成本轮：UTF-16 文本的 read 回退解码
//
// 真机来源（smoke7）：55085 用 PowerShell `python explore.py > explore_out.txt 2>&1`
// 产出 UTF-16（无 BOM 时也含 null 字节），宿主 read 只回 "binary file"；模型随后重写
// 5 个 dump/probe 脚本、换文件名再读。585-41 也两次撞同一形态。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeUtf16TextFile } from '../src/entry/loop.ts';

function withFile(name: string, buf: Buffer): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'tf-u16-'));
  const path = join(dir, name);
  writeFileSync(path, buf);
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('UTF-16LE BOM 文本可解码', () => {
  const f = withFile('a.txt', Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from('hello\n世界', 'utf16le')]));
  try {
    const d = decodeUtf16TextFile(f.path);
    assert.equal(d?.encoding, 'utf-16le');
    assert.equal(d?.text, 'hello\n世界');
  } finally { f.cleanup(); }
});

test('UTF-16BE BOM 文本可解码', () => {
  const le = Buffer.from('abc', 'utf16le');
  const be = Buffer.from(le); be.swap16();
  const f = withFile('b.txt', Buffer.concat([Buffer.from([0xFE, 0xFF]), be]));
  try {
    const d = decodeUtf16TextFile(f.path);
    assert.equal(d?.encoding, 'utf-16be');
    assert.equal(d?.text, 'abc');
  } finally { f.cleanup(); }
});

test('无 BOM 的 UTF-16LE（null 字节分布）同样识别', () => {
  const f = withFile('c.txt', Buffer.from('line one\nline two\n', 'utf16le'));
  try {
    const d = decodeUtf16TextFile(f.path);
    assert.equal(d?.encoding, 'utf-16le');
    assert.equal(d?.text, 'line one\nline two\n');
  } finally { f.cleanup(); }
});

test('zip/xlsx 等真二进制返回 null（不误当文本）', () => {
  const f = withFile('d.xlsx', Buffer.from([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0xFF, 0x00, 0x01]));
  try {
    assert.equal(decodeUtf16TextFile(f.path), null);
  } finally { f.cleanup(); }
});

test('普通 UTF-8 文本不会被误判（没有 null 字节）', () => {
  const f = withFile('e.txt', Buffer.from('plain utf-8 text\n第二行\n', 'utf8'));
  try {
    assert.equal(decodeUtf16TextFile(f.path), null);
  } finally { f.cleanup(); }
});
