import type { VoiceBriefConfig } from '../config/schema';
import type { VoiceBriefPaths } from '../config/types';
import type { VoiceBriefHookAudio, VoiceBriefHookBrief, VoiceBriefHookContext, VoiceBriefHookSkipReason } from '../hook/schema';
import type { VoicePersona } from '../persona/types';

export const VOICE_BRIEF_DAEMON_ARGUMENT = '--voice-brief-daemon';

// 播放器进程上报给 PulseAudio/PipeWire 的 application.name，
// ducking 据此排除 voice-brief 自己的播放流，避免多实例互相压低
export const VOICE_BRIEF_PLAYER_APPLICATION_NAME = 'voice-brief';

export type BriefKind = VoiceBriefHookBrief['kind'];

export type ProgressPriority = VoiceBriefHookBrief['priority'];

export interface SynthesizeInput {
	text: string;
	kind: BriefKind;
	persona?: VoicePersona;
	config: VoiceBriefConfig;
	paths: VoiceBriefPaths;
}

export interface ProviderCacheDescriptor {
	extension: string;
	keyData: Record<string, unknown>;
}

export interface SynthesizeResult {
	audioFile: string;
	provider: string;
	audioDurationMs?: number;
}

export interface SpeechAlignmentCue {
	endChar: number;
	endMs: number;
	startChar: number;
	startMs: number;
	text: string;
}

export interface SpeechAlignment {
	cues: SpeechAlignmentCue[];
	source: string;
}

export interface PcmSource {
	sampleRate: number;
	chunks: AsyncIterable<Uint8Array>;
}

export interface StreamingPlayback {
	sampleRate: number;
	firstPacketMs: number;
	read(): AsyncIterable<Uint8Array>;
	snapshots?(thresholdsMs: readonly number[]): AsyncIterable<{ wav: Buffer<ArrayBuffer>; durationMs: number; }>;
	completion: Promise<number>;
	cancel(): void;
}

export interface PreparedAudioResult extends SynthesizeResult {
	stream?: StreamingPlayback;
	source: 'cache' | 'provider';
}

export interface ProviderSynthesisTask {
	provider: string;
	source: PreparedAudioResult['source'];
	result: Promise<PreparedAudioResult>;
}

export interface ProviderCheckResult {
	ok: boolean;
	message: string;
}

export interface TtsProvider {
	readonly id: string;
	check(config: VoiceBriefConfig): Promise<ProviderCheckResult>;
	getCacheDescriptor(input: SynthesizeInput): ProviderCacheDescriptor;
	synthesizeStream?(input: SynthesizeInput, signal: AbortSignal): Promise<PcmSource | undefined>;
	synthesize(input: SynthesizeInput): Promise<SynthesizeResult>;
}

export interface PlayerCheckResult {
	ok: boolean;
	command?: string;
	message: string;
}

export interface DuckingCheckResult {
	available: boolean;
	enabled: boolean;
	message: string;
}

export interface RuntimeProgressSkipResult {
	status: 'skipped';
	message: string;
	reason: 'duplicate' | 'throttled';
}

export interface RuntimeNormalizedBrief {
	text: string;
	kind: BriefKind;
	limitChars: number;
	originalChars: number;
	adjusted: boolean;
	boundary: boolean;
}

export interface SpeakTextOptions {
	agent?: string;
	model?: string;
	personaName?: string;
	priority?: ProgressPriority;
	session?: string;
}

export interface DaemonHealthResult {
	pid: number;
	version: string;
}

export interface DaemonSubmitRequest {
	kind: BriefKind;
	text: string;
	options?: SpeakTextOptions;
}

export type DaemonSubmitResult =
	| { status: 'cached'; requestId: string; provider: string; warning?: string; }
	| { status: 'synthesizing'; requestId: string; provider: string; warning?: string; }
	| { status: 'skipped'; requestId: string; reason: RuntimeAdmissionSkipReason; }
	| { status: 'rejected'; requestId: string; reason: 'capacity'; provider: string; };

export interface DaemonShutdownResult {
	accepted: true;
}

export interface DaemonRuntimeConfigInput {
	playbackStartDelayMs: number;
}

export type DaemonRuntimeConfigResult = DaemonRuntimeConfigInput;

export interface VoiceBriefDaemonApi {
	configureRuntime(input: DaemonRuntimeConfigInput): Promise<DaemonRuntimeConfigResult>;
	health(): Promise<DaemonHealthResult>;
	shutdown(): Promise<DaemonShutdownResult>;
	submit(request: DaemonSubmitRequest): Promise<DaemonSubmitResult>;
}

export interface RuntimeSpeechTask {
	brief: string;
	config: VoiceBriefConfig;
	eventContext: VoiceBriefHookContext;
	kind: BriefKind;
	paths: VoiceBriefPaths;
	sequence: number;
}

export type RuntimeAdmissionSkipReason = Exclude<VoiceBriefHookSkipReason, 'player_disabled'>;

export type RuntimeSpeechAdmission =
	| { status: 'admitted'; speech: RuntimeSpeechTask; warning?: string; }
	| { status: 'skipped'; reason: RuntimeAdmissionSkipReason; };

export interface RuntimeSpeechStart {
	provider: string;
	status: 'cached' | 'synthesizing';
	completion: Promise<PreparedSpeechTask | undefined>;
}

export interface PreparedSpeechTask extends RuntimeSpeechTask {
	alignmentTask?: RuntimeAlignmentTask;
	audio: VoiceBriefHookAudio;
	persona?: VoicePersona;
	result: PreparedAudioResult;
	volume?: number;
}

export interface RuntimeAlignmentTask {
	delivered: boolean;
	result?: SpeechAlignment;
	completion: Promise<void>;
}
