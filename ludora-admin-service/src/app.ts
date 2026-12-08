import cors from 'cors';
import express, { type ErrorRequestHandler, type Express } from 'express';

import { createClientErrorReportHandlers, markApiRoutePrefix, observeApiErrors, requestIdHeader, suppressApiFailureLog } from './apiErrorLogging.js';
import { apiFailureDiagnostics } from './apiFailureDiagnostics.js';
import type { AmazonTitleExtractionService } from './amazonTitleExtraction/amazonTitleExtractionService.js';
import type { AdminAuthOptions } from './auth/adminAuth.js';
import { requireAdminAuth, requireInternalApiAuth } from './auth/adminAuth.js';
import type { BggItemImporter } from './bgg/bggItemImporter.js';
import type { DescriptionGenerationService } from './descriptionGeneration/descriptionGenerationService.js';
import { isDatabaseUnavailable, type Database } from './db.js';
import type { CatalogImageHasher } from './catalogImageHash.js';
import type { DiscoveryOperationsClient } from './discoveryOperations.js';
import type { CoverFlatteningWorkflowManager } from './coverFlatteningWorkflow.js';
import type { ContinuousItemUpdateWorkerManager } from './continuousItemUpdateWorkerManager.js';
import type { ImageSimilarityService } from './imageSimilarity/imageSimilarityService.js';
import type { ItemMatchingService } from './itemMatching/itemMatchingService.js';
import { createAmazonTitleExtractionRouter } from './routes/amazonTitleExtraction.js';
import { createAuthRouter } from './routes/auth.js';
import { createDescriptionGenerationRouter } from './routes/descriptionGeneration.js';
import { createCoverFlatteningWorkflowRouter } from './routes/coverFlatteningWorkflow.js';
import { createDiscoveryRouter } from './routes/discovery.js';
import { createFeedbackRouter } from './routes/feedback.js';
import { createHealthRouter } from './routes/health.js';
import { createImageSimilarityRouter } from './routes/imageSimilarity.js';
import { createLocalCoverWorkflowRouter } from './routes/localCoverWorkflow.js';
import {
  createOperationsRouter,
  type ExternalCoverImageOptimizerRunner
} from './routes/operations.js';
import { createStoresRouter } from './routes/stores.js';
import { createStoreItemReviewRouter } from './routes/storeItemReview.js';
import { createTutorialCurationRouter } from './routes/tutorialCuration.js';
import { createTranslationRouter } from './routes/translation.js';
import { createPublicWebBotAuthRouter, createWebBotAuthSigningRouter } from './routes/webBotAuth.js';
import { createStoreItemTranslateAndApproveWorkflow } from './storeItemReview/storeItemTranslateAndApproveWorkflow.js';
import type { TranslationService } from './translation/translationService.js';
import type { LocalCoverWorkflowManager } from './localCoverWorkflow.js';
import type { ProductDetailsEnrichmentService } from './productDetailsExtraction/productDetailsExtractionService.js';
import type { StoreProfileDetectionService } from './storeProfileDetection/storeProfileDetectionService.js';
import type { StoreItemUpdateScheduleManager } from './storeItemUpdateScheduleManager.js';
import type { WebBotAuthService } from './webBotAuth/webBotAuthService.js';
import { createWebsiteImportsRouter, websiteImportsPath } from './routes/websiteImports.js';
import type { WebsiteExtraction } from './websiteImports/websiteExtraction.js';
import type { WebsiteCoverService } from './websiteImports/websiteImage.js';

type HttpError = Error & {
  status?: number;
  type?: string;
};

type CreateAppOptions = {
  catalogImageHasher?: CatalogImageHasher;
  adminAuth?: AdminAuthOptions;
  amazonTitleExtractionService?: AmazonTitleExtractionService;
  bggItemImporter?: BggItemImporter;
  coverFlatteningWorkflowManager?: CoverFlatteningWorkflowManager;
  continuousItemUpdateWorkerManager?: ContinuousItemUpdateWorkerManager;
  database: Database;
  corsOrigin?: string | string[];
  trustProxyRequestId?: boolean;
  descriptionGenerationService?: DescriptionGenerationService;
  externalCoverImageOptimizer?: ExternalCoverImageOptimizerRunner;
  itemMatchingService?: ItemMatchingService;
  imageSimilarityService?: ImageSimilarityService;
  localCoverWorkflowManager?: LocalCoverWorkflowManager;
  operationsClient?: DiscoveryOperationsClient;
  productDetailsEnrichmentService?: ProductDetailsEnrichmentService;
  storeProfileDetectionService?: StoreProfileDetectionService;
  storeItemUpdateScheduleManager?: StoreItemUpdateScheduleManager;
  perStoreSchedule?: boolean;
  translationService?: TranslationService;
  verifiedSitemapStoreIds?: readonly string[];
  webBotAuthService?: WebBotAuthService;
  websiteExtraction?: WebsiteExtraction;
  websiteCoverService?: WebsiteCoverService;
};

export function createApp({
  catalogImageHasher,
  adminAuth,
  amazonTitleExtractionService,
  bggItemImporter,
  coverFlatteningWorkflowManager,
  continuousItemUpdateWorkerManager,
  database,
  corsOrigin,
  trustProxyRequestId,
  descriptionGenerationService,
  externalCoverImageOptimizer,
  itemMatchingService,
  imageSimilarityService,
  localCoverWorkflowManager,
  operationsClient,
  productDetailsEnrichmentService,
  storeProfileDetectionService,
  storeItemUpdateScheduleManager,
  perStoreSchedule,
  translationService,
  verifiedSitemapStoreIds,
  webBotAuthService,
  websiteExtraction,
  websiteCoverService
}: CreateAppOptions): Express {
  const app = express();

  app.use(observeApiErrors('', trustProxyRequestId));
  app.use(cors({ credentials: Boolean(adminAuth), origin: corsOrigin, exposedHeaders: [requestIdHeader] }));
  app.post('/client-errors', suppressApiFailureLog, ...createClientErrorReportHandlers([
    'auth', 'ai', 'feedback', 'operations', 'items', 'stores', 'discovery', 'front-page', 'other'
  ]));
  app.use(
    websiteImportsPath,
    markApiRoutePrefix(websiteImportsPath),
    ...(adminAuth ? [requireAdminAuth(adminAuth)] : []),
    createWebsiteImportsRouter(database, websiteExtraction, websiteCoverService)
  );
  app.use(express.json());
  app.use(createHealthRouter());
  if (webBotAuthService) {
    app.use(createPublicWebBotAuthRouter(webBotAuthService));
  }
  if (adminAuth) {
    app.use(createAuthRouter(adminAuth));
    const feedbackPath = '/admin/feedback';
    app.use(feedbackPath, markApiRoutePrefix(feedbackPath), createFeedbackRouter(database, adminAuth));
    app.use(requireAdminAuth(adminAuth));
  }
  app.use(createStoresRouter(database, storeProfileDetectionService));
  app.use(createDiscoveryRouter(database, itemMatchingService, bggItemImporter, productDetailsEnrichmentService, catalogImageHasher));
  app.use(
    createStoreItemReviewRouter(
      descriptionGenerationService
        ? createStoreItemTranslateAndApproveWorkflow(database, descriptionGenerationService)
        : undefined
    )
  );
  app.use(createAmazonTitleExtractionRouter(amazonTitleExtractionService));
  app.use(createDescriptionGenerationRouter(descriptionGenerationService));
  app.use(createTranslationRouter(translationService));
  app.use(createTutorialCurationRouter(database));
  if (imageSimilarityService) {
    app.use(createImageSimilarityRouter(imageSimilarityService));
  }
  if (webBotAuthService && adminAuth) {
    const signaturesPath = '/admin/web-bot-auth/signatures';
    app.use(
      signaturesPath,
      markApiRoutePrefix(signaturesPath),
      requireInternalApiAuth(adminAuth),
      createWebBotAuthSigningRouter(webBotAuthService)
    );
  }
  if (coverFlatteningWorkflowManager) {
    app.use(createCoverFlatteningWorkflowRouter(coverFlatteningWorkflowManager));
  }
  if (localCoverWorkflowManager) {
    app.use(createLocalCoverWorkflowRouter(localCoverWorkflowManager));
  }
  if (operationsClient) {
    app.use(
      createOperationsRouter(
        operationsClient,
        database,
        externalCoverImageOptimizer,
        continuousItemUpdateWorkerManager,
        storeItemUpdateScheduleManager,
        verifiedSitemapStoreIds,
        perStoreSchedule
      )
    );
  }
  app.use(jsonErrorHandler);

  return app;
}

const jsonErrorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
  if (isJsonParseError(error)) {
    response.locals.apiFailureCode = 'invalid_json';
    response.status(400).json({
      error: {
        message: 'Invalid JSON body'
      }
    });
    return;
  }

  const databaseError = error as { code?: string; constraint?: string };
  if (databaseError.code === '23505' && databaseError.constraint === 'store_items_active_target_uidx') {
    response.locals.apiFailureCode = 'active_store_item_conflict';
    response.status(409).json({ error: { message: 'Another active record already represents this target URL in this store. Disable it before activating this record.' } });
    return;
  }
  if (isDatabaseUnavailable(error)) {
    response.locals.apiFailureCode = 'database_unavailable';
    response.locals.apiFailureDetails = apiFailureDiagnostics(error, true);
    response.status(503).json({ error: { message: 'Database temporarily unavailable' } });
    return;
  }

  const message = error instanceof Error ? error.message : 'Internal server error';
  const httpError = error as HttpError;
  const status = typeof httpError.status === 'number' ? httpError.status : 500;
  if (status >= 500) response.locals.apiFailureDetails = apiFailureDiagnostics(error);

  response.status(status).json({
    error: {
      message
    }
  });
};

function isJsonParseError(error: unknown): error is HttpError {
  const httpError = error as HttpError;
  return error instanceof SyntaxError && httpError.status === 400 && httpError.type === 'entity.parse.failed';
}
