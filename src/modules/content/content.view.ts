import { GeneratedContentOutput } from './content.service.js';

export function serializeCapabilities(capabilities: {
  textProvider: string | null;
  imageProvider: string | null;
  ttsProvider: string;
  ffmpeg: { available: boolean; version?: string; binaryPath: string };
}) {
  return capabilities;
}

export function serializeGeneratedContent(generated: GeneratedContentOutput) {
  return { generated };
}
