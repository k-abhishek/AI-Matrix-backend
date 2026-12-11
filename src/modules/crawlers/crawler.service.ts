import crawlerRepository, { CrawlerRepository } from './crawler.repository';
import { validateSafeUrl } from '../../utils/url';
import { sanitizeCollectionName } from '../../utils/hashing';
import { NotFoundError, BadRequestError } from '../../lib/errors';
import { Crawler } from '@prisma/client';
import crawlService from '../../services/crawl.service';
import sitemapService from '../../services/sitemap.service';
import qdrantService from '../../services/qdrant.service';
import storageService from '../../services/storage.service';
import logger from '../../lib/logger';
import prisma from '../../lib/prisma';
import { WorkspaceContext } from '../../middleware/auth';
import knowledgeBaseService from '../knowledge/knowledge-base.service';
import knowledgeIngestionService from '../knowledge/knowledge-ingestion.service';
import { CreateCrawlerDto, UpdateCrawlerDto, CrawlerMetricsResponse } from '../../types';

export class CrawlerService {
  constructor(private repo: CrawlerRepository = crawlerRepository) {}

  async createCrawler(
    dto: Omit<CreateCrawlerDto, 'sitemapUrl'> & {
      sitemapUrl?: string;
      sitemapXml?: string;
      knowledgeBaseId?: string;
      description?: string;
      autoStart?: boolean;
    },
    ctx?: WorkspaceContext
  ): Promise<Crawler & { knowledgeBaseId: string | null; crawlRunId?: string }> {
    const targetCollection = sanitizeCollectionName(dto.name);
    const existingCrawlers = await this.repo.findAll();
    const conflict = existingCrawlers.find(
      (c) => sanitizeCollectionName(c.name) === targetCollection
    );
    if (conflict) {
      throw new BadRequestError(
        `A crawler with collection name '${targetCollection}' already exists ('${conflict.name}')`
      );
    }

    if (!dto.sitemapUrl && !dto.sitemapXml?.trim()) {
      throw new BadRequestError('Either sitemapUrl or sitemapXml must be provided');
    }

    let resolvedSitemapUrl = dto.sitemapUrl?.trim() || '';
    let baseUrl = dto.baseUrl?.trim() || '';
    let allowedHosts = dto.allowedHosts && dto.allowedHosts.length > 0 ? dto.allowedHosts : [];

    if (resolvedSitemapUrl) {
      const parsedUrl = validateSafeUrl(resolvedSitemapUrl);
      if (!baseUrl) baseUrl = parsedUrl.origin;
      if (allowedHosts.length === 0) allowedHosts = [parsedUrl.hostname];
    } else if (dto.sitemapXml) {
      const derivedOrigin = sitemapService.extractBaseUrlFromXml(dto.sitemapXml);
      if (!baseUrl) {
        if (!derivedOrigin) {
          throw new BadRequestError('Could not extract a valid URL from sitemapXml; please provide baseUrl');
        }
        baseUrl = derivedOrigin;
      }
      const parsedBase = validateSafeUrl(baseUrl);
      if (allowedHosts.length === 0) allowedHosts = [parsedBase.hostname];
      resolvedSitemapUrl = `${parsedBase.origin}/sitemap.xml`;
    }

    const settings: Record<string, any> = {
      maxPages: dto.maxPages ?? 1000,
      maxConcurrency: dto.maxConcurrency ?? 3,
      requestTimeoutMs: dto.requestTimeoutMs ?? 15000,
      requestDelayMs: dto.requestDelayMs ?? 500,
      ...(dto.sitemapXml ? { sitemapXml: dto.sitemapXml } : {}),
    };

    let knowledgeBaseId: string | null = dto.knowledgeBaseId ?? null;
    const workspaceId = ctx?.workspaceId || null;

    if (!knowledgeBaseId && ctx?.workspaceId && ctx?.userId) {
      const kb = await knowledgeBaseService.createKnowledgeBase(ctx, {
        name: dto.name,
        description: dto.description || `Website knowledge base crawled from ${baseUrl}`,
        scope: 'WORKSPACE',
      });
      knowledgeBaseId = kb.id;
    }

    const crawler = await this.repo.create({
      name: dto.name,
      sitemapUrl: resolvedSitemapUrl,
      baseUrl,
      allowedHosts,
      includePatterns: dto.includePatterns || [],
      excludePatterns: dto.excludePatterns || [],
      settings,
      enabled: dto.enabled !== undefined ? dto.enabled : true,
      ...(workspaceId ? { workspaceId } : {}),
      ...(knowledgeBaseId ? { knowledgeBase: { connect: { id: knowledgeBaseId } } } : {}),
    });

    if (knowledgeBaseId) {
      await knowledgeIngestionService
        .ensureCrawlerSource({
          crawlerId: crawler.id,
          knowledgeBaseId,
          workspaceId,
          ownerUserId: ctx?.userId || workspaceId || 'system',
          name: crawler.name,
          uri: crawler.baseUrl,
        })
        .catch((err) => {
          logger.warn(`Failed to create KnowledgeSource for crawler ${crawler.id}: ${err.message}`);
        });
    }

    let crawlRunId: string | undefined;
    if (dto.autoStart) {
      const started = await this.triggerCrawl(crawler.id, false);
      crawlRunId = started.crawlRunId;
    }

    logger.info(`Crawler created: ${crawler.name} (${crawler.id}) -> KB=${knowledgeBaseId || 'none'}`);
    return { ...crawler, ...(crawlRunId ? { crawlRunId } : {}) };
  }

  async getAllCrawlers(ctx?: WorkspaceContext): Promise<Crawler[]> {
    const crawlers = await this.repo.findAll();
    if (!ctx?.workspaceId) {
      return crawlers;
    }

    // Auto-link any legacy unlinked crawlers in this workspace (or without workspaceId) to a matching KB
    const result: Crawler[] = [];
    for (const c of crawlers) {
      if (c.workspaceId && c.workspaceId !== ctx.workspaceId && c.scope !== 'PLATFORM') {
        continue;
      }
      if (!c.knowledgeBaseId && ctx.userId) {
        try {
          const kb = await knowledgeBaseService.createKnowledgeBase(ctx, {
            name: c.name,
            description: `Website knowledge base crawled from ${c.baseUrl}`,
            scope: 'WORKSPACE',
          });
          const updated = await prisma.crawler.update({
            where: { id: c.id },
            data: {
              knowledgeBaseId: kb.id,
              workspaceId: c.workspaceId || ctx.workspaceId,
            },
          });
          await knowledgeIngestionService.ensureCrawlerSource({
            crawlerId: c.id,
            knowledgeBaseId: kb.id,
            workspaceId: updated.workspaceId,
            ownerUserId: ctx.userId,
            name: c.name,
            uri: c.baseUrl,
          });
          result.push(updated);
          continue;
        } catch (err: any) {
          logger.warn(`Auto-link KB failed for crawler ${c.id}: ${err.message}`);
        }
      }
      result.push(c);
    }
    return result;
  }

  async getCrawlerById(id: string): Promise<Crawler> {
    const crawler = await this.repo.findById(id);
    if (!crawler) {
      throw new NotFoundError(`Crawler with ID '${id}' not found`);
    }
    return crawler;
  }

  async updateCrawler(id: string, dto: UpdateCrawlerDto): Promise<Crawler> {
    const existing = await this.getCrawlerById(id);

    if (existing.isRunning) {
      throw new BadRequestError('Cannot update crawler settings while a crawl is running');
    }

    if (dto.name && sanitizeCollectionName(dto.name) !== sanitizeCollectionName(existing.name)) {
      const targetCollection = sanitizeCollectionName(dto.name);
      const existingCrawlers = await this.repo.findAll();
      const conflict = existingCrawlers.find(
        (c) => c.id !== id && sanitizeCollectionName(c.name) === targetCollection
      );
      if (conflict) {
        throw new BadRequestError(
          `A crawler with collection name '${targetCollection}' already exists ('${conflict.name}')`
        );
      }
    }

    if (dto.sitemapUrl) {
      validateSafeUrl(dto.sitemapUrl);
    }

    const currentSettings = (existing.settings as Record<string, any>) || {};
    const updatedSettings = {
      ...currentSettings,
      ...(dto.maxPages !== undefined && { maxPages: dto.maxPages }),
      ...(dto.maxConcurrency !== undefined && { maxConcurrency: dto.maxConcurrency }),
      ...(dto.requestTimeoutMs !== undefined && { requestTimeoutMs: dto.requestTimeoutMs }),
      ...(dto.requestDelayMs !== undefined && { requestDelayMs: dto.requestDelayMs }),
    };

    return this.repo.update(id, {
      ...(dto.name && { name: dto.name }),
      ...(dto.sitemapUrl && { sitemapUrl: dto.sitemapUrl }),
      ...(dto.baseUrl && { baseUrl: dto.baseUrl }),
      ...(dto.allowedHosts && { allowedHosts: dto.allowedHosts }),
      ...(dto.includePatterns && { includePatterns: dto.includePatterns }),
      ...(dto.excludePatterns && { excludePatterns: dto.excludePatterns }),
      settings: updatedSettings,
      ...(dto.enabled !== undefined && { enabled: dto.enabled }),
    });
  }

  async deleteCrawler(id: string): Promise<{ success: boolean; message: string }> {
    const crawler = await this.getCrawlerById(id);
    if (crawler.isRunning) {
      await crawlService.cancelCrawl(id);
    }

    try {
      const collectionName = sanitizeCollectionName(crawler.name);
      await qdrantService.deleteCollection(collectionName);
    } catch (err: any) {
      logger.warn(`Could not clean up Qdrant collection for crawler ${id}: ${err.message}`);
    }

    await this.repo.delete(id);
    logger.info(`Deleted crawler ${crawler.name} (${id})`);
    return { success: true, message: `Crawler '${crawler.name}' deleted successfully` };
  }

  async triggerCrawl(id: string, isFullCrawl = false) {
    return crawlService.triggerCrawl({ crawlerId: id, isFullCrawl });
  }

  async cancelCrawl(id: string) {
    const cancelled = await crawlService.cancelCrawl(id);
    return {
      success: true,
      message: cancelled ? 'Crawl cancelled successfully' : 'No active crawl was running for this crawler',
    };
  }

  async getCrawlerMetrics(id: string): Promise<CrawlerMetricsResponse> {
    const crawler = await this.getCrawlerById(id);
    const dbMetrics = await this.repo.getCrawlerMetrics(id);
    const collectionName = sanitizeCollectionName(crawler.name);
    const storageMetrics = await storageService.getStorageMetrics(0, collectionName);

    return {
      ...dbMetrics,
      storage: storageMetrics,
    };
  }
}

export const crawlerService = new CrawlerService();
export default crawlerService;
export { CreateCrawlerDto, UpdateCrawlerDto };
