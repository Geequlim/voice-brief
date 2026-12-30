import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { spoolPcm } from '../src/runtime/services/pcm-stream';

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vb-pcm-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

test('预缓冲后即可读取，跨包拼出完整采样，慢消费者可从头回放完整 WAV', async () => {
	const gate = Promise.withResolvers<void>();
	async function* chunks() {
		yield Buffer.from([1, 2, 3]);
		await gate.promise;
		yield Buffer.from([4, 5, 6]);
	}
	const { stream, audioFile } = await spoolPcm({ sampleRate: 1000, chunks: chunks() }, dir, 1, new AbortController(), performance.now());
	const reader = stream.read()[Symbol.asyncIterator]();
	expect((await reader.next()).value).toEqual(Buffer.from([1, 2]));
	gate.resolve();
	expect(await stream.completion).toBe(3);
	expect((await reader.next()).value).toEqual(Buffer.from([3, 4, 5, 6]));
	expect((await reader.next()).done).toBe(true);
	const wav = await fs.readFile(audioFile);
	expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
	expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
	expect(wav.readUInt32LE(24)).toBe(1000);
	expect(wav.readUInt32LE(40)).toBe(6);
	expect(Buffer.concat(await Array.fromAsync(stream.read()))).toEqual(wav.subarray(44));
});

test('短于预缓冲的有效音频正常结束，空流和残缺采样不会留下文件', async () => {
	for (const size of [0, 1, 2]) {
		const task = spoolPcm({ sampleRate: 44100, chunks: (async function* () { yield Buffer.alloc(size); })() }, dir, 100, new AbortController(), performance.now());
		if (size === 2) await expect(task).resolves.toHaveProperty('stream');
		else await expect(task).rejects.toThrow('PCM');
	}
	expect(await fs.readdir(dir)).toHaveLength(1);
});

test('播放中断流向读取器和完成信号同时报告错误', async () => {
	const gate = Promise.withResolvers<void>();
	async function* chunks() {
		yield Buffer.alloc(8);
		await gate.promise;
		throw new Error('disconnected');
	}
	const { stream } = await spoolPcm({ sampleRate: 44100, chunks: chunks() }, dir, 0, new AbortController(), performance.now());
	gate.resolve();
	await expect(stream.completion).rejects.toThrow('disconnected');
	await expect(Array.fromAsync(stream.read())).rejects.toThrow('disconnected');
});

test('渐进快照只读完整采样，跳过过期窗口，EOF 后不再生成快照', async () => {
	const next = Promise.withResolvers<void>();
	const end = Promise.withResolvers<void>();
	async function* chunks() {
		yield Buffer.alloc(401, 1);
		await next.promise;
		yield Buffer.alloc(799, 2);
		await end.promise;
		yield Buffer.alloc(4, 3);
	}
	const { stream } = await spoolPcm({ sampleRate: 1000, chunks: chunks() }, dir, 0, new AbortController(), performance.now());
	const snapshots = stream.snapshots([100, 150, 300, 400, 800])[Symbol.asyncIterator]();
	const first = (await snapshots.next()).value;
	expect(first.durationMs).toBe(200);
	expect(first.wav.readUInt32LE(40)).toBe(400);
	expect(first.wav.length).toBe(444);
	next.resolve();
	const second = (await snapshots.next()).value;
	expect(second.durationMs).toBe(600);
	expect(second.wav.readUInt32LE(4)).toBe(1236);
	expect(second.wav.subarray(44, 444)).toEqual(first.wav.subarray(44));
	end.resolve();
	await stream.completion;
	expect((await snapshots.next()).done).toBe(true);
});
