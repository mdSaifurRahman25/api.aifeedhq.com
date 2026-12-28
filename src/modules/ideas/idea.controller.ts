import { Request, Response } from 'express';
import { AppError, sendApiSuccess, sendControllerError } from '../../core/errors.js';
import { VideoVisualMode } from '../studio/studioVideo.service.js';
import { IdeaBriefStatus, IdeaFormat, IIdeaResearchSource } from './idea.model.js';
import {
  deleteIdeaBrief,
  deleteIdeaSession,
  finalizeAndSaveIdeaBrief,
  getIdeaBriefById,
  getIdeaSessionById,
  launchIdeaBriefToQueue,
  listIdeaBriefs,
  listIdeaSessions,
  sendIdeaChatTurn,
  updateIdeaBrief,
} from './idea.service.js';

export async function ideaChatTurnHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      sessionId?: string;
      message?: string;
      audioBase64?: string;
      mimeType?: string;
      language?: 'bn' | 'en' | 'mixed';
      approvePaidDeepSearch?: boolean;
      deepSearchQuery?: string;
    };
    if (!body.workspaceId?.trim()) {
      throw new AppError('workspaceId is required', 400, 'VALIDATION_ERROR');
    }
    const result = await sendIdeaChatTurn({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      workspaceId: body.workspaceId.trim(),
      sessionId: body.sessionId,
      message: body.message,
      audioBase64: body.audioBase64,
      mimeType: body.mimeType,
      language: body.language,
      approvePaidDeepSearch: Boolean(body.approvePaidDeepSearch),
      deepSearchQuery: body.deepSearchQuery,
    });
    sendApiSuccess(req, res, result);
  } catch (err) {
    sendControllerError(res, err, 'Failed to process Idea Lab turn');
  }
}

export async function listIdeaSessionsHandler(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const limit = Number(req.query.limit) || 20;
    const sessions = await listIdeaSessions({
      tenantId: req.tenant!.id,
      workspaceId,
      limit,
    });
    sendApiSuccess(req, res, { sessions });
  } catch (err) {
    sendControllerError(res, err, 'Failed to list Idea Lab sessions');
  }
}

export async function getIdeaSessionHandler(req: Request, res: Response): Promise<void> {
  try {
    const session = await getIdeaSessionById({
      tenantId: req.tenant!.id,
      sessionId: String(req.params.id || ''),
    });
    sendApiSuccess(req, res, { session });
  } catch (err) {
    sendControllerError(res, err, 'Failed to load Idea Lab session');
  }
}

export async function deleteIdeaSessionHandler(req: Request, res: Response): Promise<void> {
  try {
    await deleteIdeaSession({
      tenantId: req.tenant!.id,
      sessionId: String(req.params.id || ''),
    });
    sendApiSuccess(req, res, { deleted: true });
  } catch (err) {
    sendControllerError(res, err, 'Failed to delete Idea Lab session');
  }
}

export async function finalizeIdeaBriefHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      workspaceId?: string;
      sessionId?: string;
      title?: string;
      topic?: string;
      hook?: string;
      keyPoints?: string[];
      targetAngle?: string;
      recommendedFormat?: IdeaFormat;
      userNotes?: string;
      researchSources?: IIdeaResearchSource[];
    };
    if (!body.workspaceId?.trim()) {
      throw new AppError('workspaceId is required', 400, 'VALIDATION_ERROR');
    }
    const brief = await finalizeAndSaveIdeaBrief({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      workspaceId: body.workspaceId.trim(),
      sessionId: body.sessionId,
      title: body.title,
      topic: body.topic,
      hook: body.hook,
      keyPoints: body.keyPoints,
      targetAngle: body.targetAngle,
      recommendedFormat: body.recommendedFormat,
      userNotes: body.userNotes,
      researchSources: body.researchSources,
    });
    sendApiSuccess(req, res, { brief }, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to save Idea Brief');
  }
}

export async function listIdeaBriefsHandler(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId =
      typeof req.query.workspaceId === 'string' ? req.query.workspaceId : undefined;
    const status =
      typeof req.query.status === 'string' ? (req.query.status as IdeaBriefStatus) : undefined;
    const limit = Number(req.query.limit) || 40;
    const briefs = await listIdeaBriefs({
      tenantId: req.tenant!.id,
      workspaceId,
      status,
      limit,
    });
    sendApiSuccess(req, res, { briefs });
  } catch (err) {
    sendControllerError(res, err, 'Failed to load saved Idea Bank');
  }
}

export async function getIdeaBriefHandler(req: Request, res: Response): Promise<void> {
  try {
    const brief = await getIdeaBriefById({
      tenantId: req.tenant!.id,
      briefId: String(req.params.id || ''),
    });
    sendApiSuccess(req, res, { brief });
  } catch (err) {
    sendControllerError(res, err, 'Failed to load Idea Brief');
  }
}

export async function updateIdeaBriefHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      title?: string;
      topic?: string;
      hook?: string;
      keyPoints?: string[];
      targetAngle?: string;
      recommendedFormat?: IdeaFormat;
      userNotes?: string;
      status?: IdeaBriefStatus;
    };
    const brief = await updateIdeaBrief({
      tenantId: req.tenant!.id,
      briefId: String(req.params.id || ''),
      ...body,
    });
    sendApiSuccess(req, res, { brief });
  } catch (err) {
    sendControllerError(res, err, 'Failed to update Idea Brief');
  }
}

export async function deleteIdeaBriefHandler(req: Request, res: Response): Promise<void> {
  try {
    await deleteIdeaBrief({
      tenantId: req.tenant!.id,
      briefId: String(req.params.id || ''),
    });
    sendApiSuccess(req, res, { deleted: true });
  } catch (err) {
    sendControllerError(res, err, 'Failed to delete Idea Brief');
  }
}

export async function launchIdeaBriefHandler(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body || {}) as {
      format?: IdeaFormat;
      channelIds?: string[];
      publishNow?: boolean;
      scheduledTime?: string;
      slideCount?: number;
      visualMode?: VideoVisualMode;
      idempotencyKey?: string;
    };
    const result = await launchIdeaBriefToQueue({
      tenantId: req.tenant!.id,
      userId: req.auth!.user.id,
      briefId: String(req.params.id || ''),
      format: body.format,
      channelIds: Array.isArray(body.channelIds) ? body.channelIds : [],
      publishNow: body.publishNow,
      scheduledTime: body.scheduledTime ? new Date(body.scheduledTime) : undefined,
      slideCount: body.slideCount,
      visualMode: body.visualMode,
      idempotencyKey: body.idempotencyKey,
    });
    sendApiSuccess(req, res, result, 201);
  } catch (err) {
    sendControllerError(res, err, 'Failed to queue content from Idea Brief');
  }
}
