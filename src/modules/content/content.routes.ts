import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import {
  generateContentHandler,
  getCapabilitiesHandler,
} from './content.controller.js';

export const contentRouter = Router();

contentRouter.use(requireAuth);

contentRouter.get('/media/capabilities', getCapabilitiesHandler);
contentRouter.post('/content/generate', generateContentHandler);
