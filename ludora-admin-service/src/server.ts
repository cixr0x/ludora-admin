import { randomBytes } from 'node:crypto';

import { loadConfig } from './config.js';
import { createDatabase } from './db.js';
import { createNodeCatalogImageHasher } from './catalogImageHash.js';
import { createNodeListingImageQueryHasher } from './listingImageQueryHash.js';
import { createApp } from './app.js';
import { createAmazonTitleExtractionService } from './amazonTitleExtraction/amazonTitleExtractionService.js';
import { createOpenAiAmazonTitleExtractionClient } from './amazonTitleExtraction/openAiAmazonTitleExtractionClient.js';
import { createAiBggMatchingService } from './aiBggMatching/aiBggMatchingService.js';
import { createCodexCoverCornersClient } from './ai/codexCoverCornersClient.js';
import { createCodexAiBggMatchingClient } from './aiBggMatching/codexAiBggMatchingClient.js';
import { createAutoListEvaluationService } from './autoListEvaluation/autoListEvaluationService.js';
import { createCodexAutoListEvaluationClient } from './autoListEvaluation/codexAutoListEvaluationClient.js';
import { createBggClient } from './bgg/bggClient.js';
import { createCachedBggClient } from './bgg/cachedBggClient.js';
import { createBggItemImporter } from './bgg/bggItemImporter.js';
import { createBggMatchCache } from './bgg/bggMatchCache.js';
import { createContinuousItemUpdateWorkerManager } from './continuousItemUpdateWorkerManager.js';
import { createDescriptionGenerationService } from './descriptionGeneration/descriptionGenerationService.js';
import {
  createCoverFlatteningWorkflowManager,
  createNodeCoverFlatteningWorkflowDependencies
} from './coverFlatteningWorkflow.js';
import { createOpenAiDescriptionGenerationClient } from './descriptionGeneration/openAiDescriptionGenerationClient.js';
import { createDiscoveryOperationsClient } from './discoveryOperationsClient.js';
import { createNodeExternalCoverImageOptimizerDependencies, optimizeExternalCoverImages } from './externalCoverImageOptimizer.js';
import { createCodexCatalogMatchClient } from './itemMatching/codexCatalogMatchClient.js';
import { createItemMatchingService } from './itemMatching/itemMatchingService.js';
import {
  createImageSimilarityService,
  createNodeImageSimilarityDependencies
} from './imageSimilarity/imageSimilarityService.js';
import { createLocalDiscoveryOperationsClient } from './localDiscoveryOperationsClient.js';
import { createDiscoveryBrowserFailureRecorder } from './discoveryBrowserFailure.js';
import { createLocalCoverWorkflowManager, createNodeLocalCoverWorkflowDependencies } from './localCoverWorkflow.js';
import { createOpenAiProductDetailsExtractionClient } from './productDetailsExtraction/openAiProductDetailsExtractionClient.js';
import {
  createProductDetailsEnrichmentService,
  createProductDetailsExtractionService
} from './productDetailsExtraction/productDetailsExtractionService.js';
import { createRuntimeManagerLifecycle } from './runtimeManagerLifecycle.js';
import { createOpenAiStoreProfileDetectionClient } from './storeProfileDetection/openAiStoreProfileDetectionClient.js';
import { createStoreProfileDetectionService } from './storeProfileDetection/storeProfileDetectionService.js';
import { readVerifiedSitemapStoreIds } from './storeItemUpdateEligibility.js';
import { createStoreItemUpdateScheduleManager } from './storeItemUpdateScheduleManager.js';
import { createStoreItemUpdateScheduleService } from './storeItemUpdateScheduleService.js';
import { createOpenAiTranslationClient } from './translation/openAiTranslationClient.js';
import { createTranslationService } from './translation/translationService.js';
import { createWebBotAuthService } from './webBotAuth/webBotAuthService.js';
import { createWebsiteExtraction } from './websiteImports/websiteExtraction.js';
import { createWebsiteCoverService, downloadPublicWebsiteRasterImage } from './websiteImports/websiteImage.js';

const config = loadConfig();
const internalApiToken = config.internalApiToken ?? randomBytes(32).toString('hex');
const webBotAuthService = config.webBotAuth.privateJwkPath
  ? await createWebBotAuthService({
      contactEmail: config.webBotAuth.contactEmail,
      identityOrigin: config.webBotAuth.identityOrigin,
      privateJwkPath: config.webBotAuth.privateJwkPath
    })
  : undefined;

if (!config.databaseUrl) {
  throw new Error('LUDORA_DATABASE_URL is required');
}

const database = createDatabase(config.databaseUrl, 'interactive');
const bggMatchCache = createBggMatchCache(database);
const rawBggClient = config.bggApiToken
  ? createBggClient({
      apiToken: config.bggApiToken,
      baseUrl: config.bggApiBaseUrl
  })
  : undefined;
const bggClient = rawBggClient ? createCachedBggClient(database, rawBggClient, bggMatchCache) : undefined;
const codexOptions = { baseURL: config.codexApiBaseUrl };
const aiBggMatchingClient = createCodexAiBggMatchingClient({ ...codexOptions, bggClient: rawBggClient });
const aiBggMatchingService = createAiBggMatchingService(aiBggMatchingClient, { model: config.codexAiModel });
const autoListEvaluationClient = createCodexAutoListEvaluationClient(codexOptions);
const amazonTitleExtractionClient = createOpenAiAmazonTitleExtractionClient(codexOptions);
const amazonTitleExtractionService = createAmazonTitleExtractionService(amazonTitleExtractionClient, { model: config.codexAiModel });
const translationClient = createOpenAiTranslationClient(codexOptions);
const translationService = createTranslationService(database, translationClient, { model: config.codexAiModel });
const descriptionGenerationClient = createOpenAiDescriptionGenerationClient(codexOptions);
const descriptionGenerationService = createDescriptionGenerationService(descriptionGenerationClient, { model: config.codexAiModel });
const productDetailsExtractionClient = createOpenAiProductDetailsExtractionClient(codexOptions);
const productDetailsExtractionService = createProductDetailsExtractionService(productDetailsExtractionClient, { model: config.codexAiModel });
const productDetailsEnrichmentService = createProductDetailsEnrichmentService(database, productDetailsExtractionService);
const storeProfileAiClient = createOpenAiStoreProfileDetectionClient(codexOptions);
const storeProfileDetectionService = createStoreProfileDetectionService({
  aiClient: storeProfileAiClient,
  model: config.codexAiModel
});
const externalCoverImageOptimizerDependencies = createNodeExternalCoverImageOptimizerDependencies(config.localCoverWorkflow);
const catalogImageHasher = createNodeCatalogImageHasher({
  downloadImage: externalCoverImageOptimizerDependencies.downloadImage,
  packageDir: config.discoveryRunner.packageDir,
  pythonExecutable: config.discoveryRunner.pythonExecutable
});
const listingImageQueryHasher = createNodeListingImageQueryHasher({
  downloadImage: externalCoverImageOptimizerDependencies.downloadImage,
  packageDir: config.discoveryRunner.packageDir,
  pythonExecutable: config.discoveryRunner.pythonExecutable
});
externalCoverImageOptimizerDependencies.catalogImageHasher = catalogImageHasher;
const bggItemImporter = bggClient ? createBggItemImporter(database, bggClient, catalogImageHasher) : undefined;
const localOperationsClient =
  config.discoveryRunner.mode === 'local'
    ? createLocalDiscoveryOperationsClient({
        browserFetchTimeoutSeconds: config.discoveryRunner.browserFetchTimeoutSeconds,
        databaseUrl: config.backgroundDatabaseUrl,
        persistBrowserFailure: createDiscoveryBrowserFailureRecorder(database),
        envFile: config.discoveryRunner.envFile,
        internalApiToken,
        packageDir: config.discoveryRunner.packageDir,
        pythonExecutable: config.discoveryRunner.pythonExecutable
      })
    : undefined;
const operationsClient =
  config.discoveryRunner.mode === 'http'
    ? createDiscoveryOperationsClient(config.discoveryRunner.apiUrl)
    : localOperationsClient;
const shutdownOperationsClient = localOperationsClient
  ? () => localOperationsClient.shutdown()
  : async () => undefined;
const perStoreSchedule = config.continuousItemUpdateWorker.perStoreSchedule;
const continuousItemUpdateWorkerManager =
  config.continuousItemUpdateWorker.enabled && config.discoveryRunner.mode === 'local'
    ? createContinuousItemUpdateWorkerManager({
        adminApiUrl: `http://127.0.0.1:${config.port}`,
        concurrency: config.continuousItemUpdateWorker.concurrency,
        databaseUrl: config.backgroundDatabaseUrl,
        envFile: config.discoveryRunner.envFile,
        internalApiToken,
        itemTimeoutSeconds: config.continuousItemUpdateWorker.itemTimeoutSeconds,
        leaseSeconds: config.continuousItemUpdateWorker.leaseSeconds,
        packageDir: config.discoveryRunner.packageDir,
        perStoreSchedule,
        pollSeconds: config.continuousItemUpdateWorker.pollSeconds,
        pythonExecutable: config.discoveryRunner.pythonExecutable
      })
    : undefined;
const verifiedSitemapStoreIds = readVerifiedSitemapStoreIds(config.discoveryRunner.envFile);
const storeItemUpdateScheduleDatabase = config.continuousItemUpdateWorker.enabled
  ? createDatabase(config.backgroundDatabaseUrl ?? config.databaseUrl, 'maintenance')
  : undefined;
const storeItemUpdateScheduleManager = storeItemUpdateScheduleDatabase
  ? createStoreItemUpdateScheduleManager({
      perStoreSchedule,
      scheduleService: createStoreItemUpdateScheduleService(storeItemUpdateScheduleDatabase, {
        perStoreSchedule,
        verifiedSitemapStoreIds
      })
    })
  : undefined;
const runtimeManagerLifecycle = createRuntimeManagerLifecycle({
  continuousItemUpdateWorkerManager,
  dailyItemDiscoveryEnabled: config.dailyItemDiscoverySchedule.enabled,
  operationsClient,
  storeItemUpdateScheduleManager
});
const localCoverWorkflowManager = createLocalCoverWorkflowManager(
  database,
  { ...createNodeLocalCoverWorkflowDependencies(config.localCoverWorkflow), catalogImageHasher }
);
const imageSimilarityService = createImageSimilarityService(
  { ...createNodeImageSimilarityDependencies({
    downloadImage: externalCoverImageOptimizerDependencies.downloadImage,
    packageDir: config.discoveryRunner.packageDir,
    pythonExecutable: config.discoveryRunner.pythonExecutable
  }), listingImageQueryHasher, catalogImageHasher: createNodeCatalogImageHasher({
    downloadImage: externalCoverImageOptimizerDependencies.downloadImage,
    packageDir: config.discoveryRunner.packageDir,
    pythonExecutable: config.discoveryRunner.pythonExecutable,
    maxDecodePixels: 16_000_000
  }) }
);
const autoListEvaluationService = createAutoListEvaluationService(database, autoListEvaluationClient, {
  imageSimilarityService,
  model: config.codexAiModel
});
const previewImageOptions = {
  downloadImage: downloadPublicWebsiteRasterImage,
  packageDir: config.discoveryRunner.packageDir,
  pythonExecutable: config.discoveryRunner.pythonExecutable
};
const previewListingHasher = createNodeListingImageQueryHasher(previewImageOptions);
const previewCatalogHasher = createNodeCatalogImageHasher({ ...previewImageOptions, maxDecodePixels: 16_000_000 });
const catalogMatchPreviewImages = {
  listingImageQueryHasher: previewListingHasher,
  catalogImageHasher: previewCatalogHasher,
  imageSimilarityService: createImageSimilarityService({
    ...createNodeImageSimilarityDependencies(previewImageOptions),
    listingImageQueryHasher: previewListingHasher,
    catalogImageHasher: previewCatalogHasher
  })
};
const itemMatchingService = createItemMatchingService(database, {
  aiBggMatchingService,
  autoListEvaluationService,
  bggClient,
  bggItemImporter,
  bggMatchCache,
  catalogImageHasher,
  catalogMatchAgentClient: createCodexCatalogMatchClient({ ...codexOptions, model: config.codexAiModel }),
  catalogMatchPreviewImages,
  listingImageQueryHasher,
  imageSimilarityService
});
const coverFlatteningWorkflowManager = createCoverFlatteningWorkflowManager(
  database,
  { ...createNodeCoverFlatteningWorkflowDependencies({
    config: { ...config.localCoverWorkflow, workDir: config.coverFlatteningWorkDir },
    detectAiCorners: createCodexCoverCornersClient(codexOptions),
    packageDir: config.discoveryRunner.packageDir,
    pythonExecutable: config.discoveryRunner.pythonExecutable
  }), catalogImageHasher }
);
const app = createApp({
  catalogImageHasher,
  adminAuth: { ...config.adminAuth, internalApiToken },
  amazonTitleExtractionService,
  bggItemImporter,
  coverFlatteningWorkflowManager,
  continuousItemUpdateWorkerManager,
  database,
  corsOrigin: config.corsOrigin,
  trustProxyRequestId: config.trustProxyRequestId,
  descriptionGenerationService,
  externalCoverImageOptimizer: {
    run: (options) => optimizeExternalCoverImages(database, externalCoverImageOptimizerDependencies, options)
  },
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
  websiteExtraction: createWebsiteExtraction({ ...codexOptions, model: config.codexAiModel }),
  websiteCoverService: createWebsiteCoverService(externalCoverImageOptimizerDependencies, catalogImageHasher)
});

const server = app.listen(config.port, config.host, () => {
  console.log(`ludora-admin-service listening on ${config.host}:${config.port}`);
  runtimeManagerLifecycle.start();
});

let isShuttingDown = false;

async function shutdown(): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  const closeServer = new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
  try {
    await runtimeManagerLifecycle.shutdown();
    await shutdownOperationsClient();
    await closeServer;
    await storeItemUpdateScheduleDatabase?.close?.();
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}

process.on('SIGINT', () => {
  void shutdown();
});

process.on('SIGTERM', () => {
  void shutdown();
});
