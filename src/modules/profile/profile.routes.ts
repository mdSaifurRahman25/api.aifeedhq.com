import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import {
  getProfileHandler,
  updateProfileHandler,
  uploadProfileCharacterPoseHandler,
} from './profile.controller.js';

export const profileRouter = Router();

profileRouter.get('/profile', requireAuth, getProfileHandler);
profileRouter.patch('/profile', requireAuth, updateProfileHandler);
profileRouter.post('/profile/character-pose', requireAuth, uploadProfileCharacterPoseHandler);
