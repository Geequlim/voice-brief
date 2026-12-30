import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { PcmSource, StreamingPlayback } from '../types';

function wavHeader(rate: number, bytes: number) {
	const header = Buffer.alloc(44);
	header.write('RIFF');
	header.writeUInt32LE(36 + bytes, 4);
	header.write('WAVEfmt ', 8);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(rate, 24);
	header.writeUInt32LE(rate * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write('data', 36);
	header.writeUInt32LE(bytes, 40);
	return header;
}

// A single writer publishes only committed, whole s16le samples. A queued or slow
// player can fall behind without blocking synthesis or retaining PCM in memory.
export async function spoolPcm(source: PcmSource, dir: string, bufferMs: number, controller: AbortController, started: number) {
	await fs.mkdir(dir, { recursive: true });
	const audioFile = path.join(dir, `voice-brief-${randomUUID()}.wav`);
	const writer = await fs.open(audioFile, 'wx', 0o600);
	const { sampleRate, chunks } = source;
	const threshold = Math.max(1, Math.ceil(sampleRate * bufferMs / 1000)) * 2;
	const ready = Promise.withResolvers<void>();
	let changed = Promise.withResolvers<void>();
	let bytes = 0;
	let firstPacketMs = 0;
	let done = false;
	const completion = (async () => {
		try {
			await writer.writeFile(wavHeader(sampleRate, 0));
			for await (const chunk of chunks) {
				controller.signal.throwIfAborted();
				if (!chunk.length) continue;
				if (!bytes) firstPacketMs = Math.round(performance.now() - started);
				await writer.writeFile(chunk);
				bytes += chunk.length;
				if (bytes >= threshold) ready.resolve();
				changed.resolve();
				changed = Promise.withResolvers<void>();
			}
			controller.signal.throwIfAborted();
			if (!bytes || bytes % 2) throw new Error('PCM 音频为空或尾部采样不完整');
			const header = await writer.write(wavHeader(sampleRate, bytes), 0, 44, 0);
			if (header.bytesWritten !== 44) throw new Error('WAV 文件头写入失败');
			return Math.round(bytes * 500 / sampleRate);
		} finally {
			await writer.close();
		}
	})();
	void completion.then(() => ready.resolve(), error => ready.reject(error)).finally(() => {
		done = true;
		changed.resolve();
	});
	try {
		await ready.promise;
	} catch (error) {
		await fs.rm(audioFile, { force: true });
		throw error;
	}
	const stream: StreamingPlayback = {
		sampleRate, firstPacketMs, completion,
		cancel: () => controller.abort(),
		// One consumer pulls cumulative snapshots. Skip thresholds crossed while
		// a previous request was in flight and never wait for it in the writer.
		async *snapshots(thresholdsMs) {
			let lastMs = 0;
			for (const thresholdMs of thresholdsMs) {
				if (thresholdMs <= lastMs) continue;
				while (!done && bytes < sampleRate * thresholdMs / 500) await changed.promise;
				if (done || controller.signal.aborted) return;
				const length = bytes - bytes % 2;
				const wav = Buffer.alloc(44 + length);
				wavHeader(sampleRate, length).copy(wav);
				const reader = await fs.open(audioFile, 'r');
				try {
					let position = 44;
					while (position < wav.length) {
						const { bytesRead } = await reader.read(wav, position, wav.length - position, position);
						if (!bytesRead) throw new Error('PCM 快照不完整');
						position += bytesRead;
					}
				} finally {
					await reader.close();
				}
				if (done || controller.signal.aborted) return;
				lastMs = length * 500 / sampleRate;
				yield { wav, durationMs: lastMs };
			}
		},
		async *read() {
			const reader = await fs.open(audioFile, 'r');
			try {
				let offset = 0;
				while (true) {
					controller.signal.throwIfAborted();
					if (done) await completion;
					const available = bytes - bytes % 2 - offset;
					if (!available) {
						if (done) return;
						await changed.promise;
						continue;
					}
					const data = Buffer.allocUnsafe(Math.min(available, 32768));
					const { bytesRead } = await reader.read(data, 0, data.length, 44 + offset);
					if (!bytesRead) throw new Error('PCM 文件提前结束');
					offset += bytesRead;
					yield data.subarray(0, bytesRead);
				}
			} finally {
				await reader.close();
			}
		},
	};
	return { audioFile, stream };
}
