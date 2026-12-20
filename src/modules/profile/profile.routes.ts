import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import {
  getProfileHandler,
  serveProfileAvatarHandler,
  serveProfileCharacterPoseHandler,
  updateProfileHandler,
  uploadProfileAvatarHandler,
  uploadProfileCharacterPoseHandler,
} from './profile.controller.js';

export const profileRouter = Router();

profileRouter.get('/profile', requireAuth, getProfileHandler);
profileRouter.patch('/profile', requireAuth, updateProfileHandler);
profileRouter.post('/profile/avatar', requireAuth, uploadProfileAvatarHandler);
profileRouter.get('/profile/avatar/:userId', serveProfileAvatarHandler);
profileRouter.post('/profile/character-pose', requireAuth, uploadProfileCharacterPoseHandler);
profileRouter.get('/profile/character-pose/:userId/:pose', serveProfileCharacterPoseHandler);
