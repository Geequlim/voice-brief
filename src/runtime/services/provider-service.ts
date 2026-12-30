import { spoolPcm } from './pcm-stream';
import fs from 'node:fs/promises';
import { AudioCppProvider } from '../providers/audiocpp-provider';
import { EdgeProvider } from '../providers/edge-provider';
import { FishProvider } from '../providers/fish-provider';
import { MockProvider } from '../providers/mock-provider';
import { OpenAiProvider } from '../providers/openai-provider';
import type { VoiceBriefConfig } from '../../config/schema';
import type { VoiceBriefPaths } from '../../config/types';
import type { VoicePersona } from '../../persona/types';
import type { BriefKind, PreparedAudioResult, ProviderSynthesisTask, SynthesizeInput, TtsProvider } from '../types';
import type { VoiceBriefRuntimeModule } from '../index';

interface ProviderGate {
	active: number;
	limit: number;
	waiters: Array<() => void>;
}

export class VoiceBriefProviderBusyError extends Error {
	constructor(readonly providerId: string) {
		super(`TTS provider 正在满负载合成: ${providerId}`);
		this.name = 'VoiceBriefProviderBusyError';
	}
}

export class VoiceBriefProviderService {
	private readonly $providerIds = ['fish', 'edge', 'mock', 'openai', 'audiocpp'] as const;
	private readonly $providerGates = new Map<string, ProviderGate>();

	private readonly $streams = new Set<AbortController>();
	private $stopping = false;

	stopStreams() {
		this.$stopping = true;
		for (const controller of this.$streams) controller.abort();
		for (const gate of this.$providerGates.values()) {
			for (const wake of gate.waiters.splice(0)) wake();
		}
	}

	constructor(readonly module: VoiceBriefRuntimeModule) {}

	listProviderIds() {
		return [...this.$providerIds];
	}

	getProvider(id: string): TtsProvider {
		if (id === 'fish') return new FishProvider(this.module);
		if (id === 'edge') return new EdgeProvider(this.module);
		if (id === 'mock') return new MockProvider(this.module);
		if (id === 'openai') return new OpenAiProvider(this.module);
		if (id === 'audiocpp') return new AudioCppProvider(this.module);
		throw new Error(`未知 TTS provider: ${id}`);
	}

	async checkAll(config: VoiceBriefConfig) {
		const checks = [];
		for (const id of this.$providerIds) {
			const provider = this.getProvider(id);
			checks.push({
				id: provider.id,
				...(await provider.check(config)),
			});
		}
		return checks;
	}

	async startSynthesisWithFallback(paths: VoiceBriefPaths, config: VoiceBriefConfig, persona: VoicePersona | undefined, kind: BriefKind, text: string): Promise<ProviderSynthesisTask> {
		const primary = persona?.provider || config.provider;
		const fallback = persona?.fallbackProvider || config.fallbackProvider;
		try {
			const task = await this.startAttempt(primary, paths, config, persona, kind, text);
			if (!fallback || fallback === primary || task.source === 'cache') return task;
			return {
				...task,
				result: task.result.catch(async error => {
					if (this.$stopping) throw error;
					const fallbackTask = await this.startAttempt(fallback, paths, config, persona, kind, text);
					return fallbackTask.result;
				}),
			};
		} catch (error) {
			if (this.$stopping || !fallback || fallback === primary) throw error;
			return this.startAttempt(fallback, paths, config, persona, kind, text);
		}
	}

	private async startAttempt(providerId: string, paths: VoiceBriefPaths, config: VoiceBriefConfig, persona: VoicePersona | undefined, kind: BriefKind, text: string): Promise<ProviderSynthesisTask> {
		const provider = this.getProvider(providerId);
		const input = { text, kind, persona, config, paths };
		const descriptor = provider.getCacheDescriptor(input);
		let cacheFile: string | undefined;

		if (config.cache.enabled) {
			const cacheKey = this.module.cacheService.createCacheKey(provider.id, text, descriptor);
			cacheFile = this.module.cacheService.resolveCacheFile(paths, provider.id, cacheKey, descriptor.extension);
			const hit = await this.module.cacheService.readFreshCacheFile(cacheFile, config.cache.ttlMs);
			if (hit) {
				return {
					provider: provider.id,
					source: 'cache' as const,
					result: Promise.resolve({ audioFile: hit, provider: provider.id, source: 'cache' }),
				};
			}
		}

		const release = this.tryAcquireProviderSlot(provider.id, this.resolveConcurrency(config, provider.id));
		if (!release) {
			const gate = this.$providerGates.get(provider.id);
			if (!gate || !this.canStream(provider, input) || this.$stopping) throw new VoiceBriefProviderBusyError(provider.id);
			// Queue outside RPC admission. The next job inherits this slot at EOF.
			const slot = new Promise<void>(resolve => gate.waiters.push(resolve));
			return {
				provider: provider.id, source: 'provider',
				result: slot.then(() => {
					if (this.$stopping) throw new Error('daemon 正在停止');
					return this.synthesize(provider, input, cacheFile, () => this.releaseProviderSlot(provider.id, gate));
				}),
			};
		}
		try {
			if (cacheFile) {
				const hit = await this.module.cacheService.readFreshCacheFile(cacheFile, config.cache.ttlMs);
				if (hit) {
					release();
					return {
						provider: provider.id,
						source: 'cache' as const,
						result: Promise.resolve({ audioFile: hit, provider: provider.id, source: 'cache' }),
					};
				}
			}
			return {
				provider: provider.id,
				source: 'provider' as const,
				result: this.synthesize(provider, input, cacheFile, release),
			};
		} catch (error) {
			release();
			throw error;
		}
	}

	private canStream(provider: TtsProvider, input: SynthesizeInput) {
		const mode = input.persona?.audiocpp?.streaming ?? input.config.providers.audiocpp?.streaming;
		return provider.synthesizeStream && mode !== false && this.module.playbackService.streamPlayer(input.config);
	}

	private async startStream(provider: TtsProvider, input: SynthesizeInput, cacheFile?: string): Promise<PreparedAudioResult | undefined> {
		const controller = new AbortController();
		this.$streams.add(controller);
		let ready = false;
		try {
			if (this.$stopping) throw new Error('daemon 正在停止');
			const started = performance.now();
			const source = await provider.synthesizeStream(input, controller.signal);
			if (!source) return undefined;
			const bufferMs = input.config.playback.streaming?.bufferMs ?? 60;
			const { stream, audioFile } = await spoolPcm(source, input.paths.tempDir, bufferMs, controller, started);
			stream.completion = stream.completion.then(async duration => {
				if (cacheFile) await this.module.cacheService.storeCacheFile(audioFile, cacheFile).catch((): undefined => undefined);
				return duration;
			}).finally(() => this.$streams.delete(controller));
			ready = true;
			return { provider: provider.id, source: 'provider', audioFile, stream };
		} catch (error) {
			const mode = input.persona?.audiocpp?.streaming ?? input.config.providers.audiocpp?.streaming;
			if (this.$stopping || mode === true) throw error;
			return undefined;
		} finally {
			if (!ready) {
				controller.abort();
				this.$streams.delete(controller);
			}
		}
	}

	private async synthesize(provider: TtsProvider, input: SynthesizeInput, cacheFile: string | undefined, release: () => void): Promise<PreparedAudioResult> {
		let deferred = false;
		try {
			if (this.canStream(provider, input)) {
				const prepared = await this.startStream(provider, input, cacheFile);
				if (prepared?.stream) {
					deferred = true;
					void prepared.stream.completion.then(release, release);
					return prepared;
				}
			}
			const result = await provider.synthesize(input);
			if (!cacheFile) return { ...result, source: 'provider' };
			await this.module.cacheService.storeCacheFile(result.audioFile, cacheFile);
			await this.removeTempFile(result.audioFile);
			return {
				audioFile: cacheFile,
				provider: result.provider,
				audioDurationMs: result.audioDurationMs,
				source: 'provider',
			};
		} finally {
			if (!deferred) release();
		}
	}

	private resolveConcurrency(config: VoiceBriefConfig, providerId: string) {
		if (providerId === 'fish') return config.providers.fish?.concurrency;
		if (providerId === 'edge') return config.providers.edge?.concurrency;
		if (providerId === 'mock') return config.providers.mock?.concurrency;
		if (providerId === 'openai') return config.providers.openai?.concurrency;
		if (providerId === 'audiocpp') return config.providers.audiocpp?.concurrency;
		return undefined;
	}

	private tryAcquireProviderSlot(providerId: string, concurrency?: number): Nullable<() => void> {
		if (concurrency === undefined) return (): undefined => undefined;
		let gate = this.$providerGates.get(providerId);
		if (!gate) {
			gate = { active: 0, limit: concurrency, waiters: [] };
			this.$providerGates.set(providerId, gate);
		}
		gate.limit = concurrency;
		if (gate.active >= gate.limit) return undefined;
		gate.active += 1;
		return () => this.releaseProviderSlot(providerId, gate);
	}

	private releaseProviderSlot(providerId: string, gate: ProviderGate) {
		const next = gate.waiters.shift();
		if (next) {
			next();
			return;
		}
		gate.active -= 1;
		if (gate.active === 0) this.$providerGates.delete(providerId);
	}

	private async removeTempFile(file: string) {
		try {
			await fs.rm(file, { force: true });
		} catch {}
	}
}
