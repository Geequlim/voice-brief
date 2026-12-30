import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseValue } from '../../infrastructure/schema';
import { SpeechAlignmentSchema } from '../../hook/schema';
import { AudioCppAlignmentProvider } from '../alignment-providers/audiocpp-alignment-provider';
import type { PreparedSpeechTask, RuntimeAlignmentTask, SpeechAlignment } from '../types';
import type { VoiceBriefRuntimeModule } from '../index';

// Keep the first two windows close, then grow them as synthesis pulls
// ahead of playback. Bound upload cost even for unusually slow speech.
const SNAPSHOTS_MS = [1350, 2550, 4500, 7800, 13500, 23000, 38000];

export class VoiceBriefAlignmentService {
	constructor(readonly module: VoiceBriefRuntimeModule) {}

	start(task: PreparedSpeechTask, onPartial?: () => void): RuntimeAlignmentTask | undefined {
		if (!task.config.alignment.enabled) return undefined;
		const alignmentTask: RuntimeAlignmentTask = {
			delivered: false,
			completion: Promise.resolve(),
		};
		const stream = task.result.stream;
		const resolve = async () => {
			if (stream) {
				const controller = new AbortController();
				const partial = this.progress(task, controller.signal, result => {
					alignmentTask.result = result;
					alignmentTask.delivered = false;
					onPartial?.();
				}).catch((): undefined => undefined);
				try {
					await stream.completion;
				} finally {
					controller.abort();
					await partial;
				}
			}
			return this.resolve(task);
		};
		alignmentTask.completion = resolve()
			.then(result => { alignmentTask.result = result; alignmentTask.delivered = false; })
			.catch((): undefined => undefined);
		return alignmentTask;
	}

	private async progress(task: PreparedSpeechTask, signal: AbortSignal, publish: (result: SpeechAlignment) => void) {
		const { alignment } = task.config;
		const config = alignment.audiocpp;
		const stream = task.result.stream;
		if (alignment.provider !== 'audiocpp' || !stream?.snapshots || !config?.baseUrl || !config.model || config.progressive === false) return;
		if (!/^zh(?:-|$)/i.test(config.language ?? '') || !/\p{Script=Han}/u.test(task.brief)) return;
		const provider = new AudioCppAlignmentProvider();
		const chars = Array.from(task.brief);
		let charsPerSecond = 5.5;
		let confirmed = 0;
		for await (const { wav, durationMs } of stream.snapshots(SNAPSHOTS_MS)) {
			if (signal.aborted) break;
			const count = Math.ceil(durationMs * charsPerSecond / 1000) + 2;
			const text = chars.slice(0, count).join('');
			try {
				const timeout = AbortSignal.timeout(900);
				const result = await provider.alignWav(config, wav, text, AbortSignal.any([signal, timeout]));
				if (signal.aborted) break;
				// Forced alignment can assign plausible times even to words not yet
				// spoken. Hold back the cut boundary and the last two candidates.
				const cues = result.cues.slice(0, -2);
				const unsafe = cues.findIndex(cue => cue.endMs > durationMs - 320 || cue.endMs <= cue.startMs);
				if (unsafe >= 0) cues.length = unsafe;
				const last = cues.at(-1);
				if (!last || last.endChar <= confirmed) continue;
				confirmed = last.endChar;
				const speed = Array.from(text.slice(0, confirmed)).length * 1000 / last.endMs;
				charsPerSecond = Math.max(3, Math.min(8, (charsPerSecond + speed) / 2));
				publish({ ...result, cues });
			} catch {
				// A missing or busy aligner must never block playback or the final pass.
				if (signal.aborted) break;
			}
		}
	}

	private async resolve(task: PreparedSpeechTask): Promise<SpeechAlignment> {
		if (task.config.alignment.provider !== 'audiocpp') throw new Error(`未知 alignment provider: ${task.config.alignment.provider}`);
		const provider = new AudioCppAlignmentProvider();
		const cacheFile = await this.resolveCacheFile(task, provider.id);
		if (cacheFile) {
			const hit = await this.module.cacheService.readFreshCacheFile(cacheFile, task.config.cache.ttlMs);
			if (hit) return parseValue(SpeechAlignmentSchema, JSON.parse(await fs.readFile(hit, 'utf-8')) as unknown);
		}

		const result = await provider.align({
			audioFile: task.result.audioFile,
			config: task.config,
			paths: task.paths,
			text: task.brief,
		});
		if (cacheFile) await this.storeJson(cacheFile, result);
		return result;
	}

	private async resolveCacheFile(task: PreparedSpeechTask, provider: string) {
		if (!task.config.cache.enabled) return undefined;
		const audioHash = createHash('sha256').update(await fs.readFile(task.result.audioFile)).digest('hex');
		const config = task.config.alignment.audiocpp;
		const key = this.module.cacheService.createCacheKey(`alignment-${provider}`, task.brief, {
			extension: 'json',
			keyData: {
				adapterVersion: 2,
				audioHash,
				language: config?.language,
				model: config?.model,
			},
		});
		return this.module.cacheService.resolveCacheFile(task.paths, `alignment-${provider}`, key, 'json');
	}

	private async storeJson(targetFile: string, value: unknown) {
		await fs.mkdir(path.dirname(targetFile), { recursive: true });
		const tempFile = `${targetFile}.${process.pid}.${randomUUID()}.tmp`;
		await fs.writeFile(tempFile, `${JSON.stringify(value)}\n`, 'utf-8');
		await fs.rename(tempFile, targetFile);
	}
}
