import prisma from '../src/lib/prisma';
import qdrantService from '../src/services/qdrant.service';
import { sanitizeCollectionName } from '../src/utils/hashing';

const LEGAL_KB_ID = '00000000-0000-4000-8000-000000000201';

async function main() {
  const crawlers = await prisma.crawler.findMany({
    select: { id: true, name: true, knowledgeBaseId: true },
  });

  const nonLegalKbs = await prisma.knowledgeBase.findMany({
    where: { id: { not: LEGAL_KB_ID } },
    select: { id: true, name: true, qdrantCollection: true },
  });

  const crawlerChunks = await prisma.crawledChunk.findMany({
    select: { qdrantPointId: true },
  });

  console.log(
    `Found ${crawlers.length} crawlers, ${crawlerChunks.length} crawled chunks, and ${nonLegalKbs.length} non-legal KnowledgeBases.`
  );

  // 1. Delete legacy per-crawler Qdrant collections (excluding legal_knowledge_base)
  const collectionNames = new Set(
    crawlers
      .map((c) => sanitizeCollectionName(c.name))
      .filter((name) => name !== 'legal_knowledge_base')
  );
  const existingCollections = await qdrantService.listCollections().catch(() => [] as string[]);

  for (const col of collectionNames) {
    if (existingCollections.includes(col)) {
      await qdrantService.deleteCollection(col);
      console.log(`Deleted legacy Qdrant collection: ${col}`);
    }
  }

  // 2. Delete Qdrant points belonging to non-legal KnowledgeBases in shared collections
  for (const kb of nonLegalKbs) {
    if (kb.qdrantCollection && existingCollections.includes(kb.qdrantCollection)) {
      try {
        await qdrantService.deleteByFilter(
          { must: [{ key: 'knowledgeBaseId', match: { value: kb.id } }] },
          kb.qdrantCollection
        );
      } catch {
        // Ignore if collection or filter has no matching points
      }
    }
  }

  // 3. Delete PostgreSQL crawler, crawl run, page, and chunk metadata
  const deletedChunks = await prisma.crawledChunk.deleteMany({});
  const deletedRunPages = await prisma.crawlRunPage.deleteMany({});
  const deletedPages = await prisma.crawledPage.deleteMany({});
  const deletedRuns = await prisma.crawlRun.deleteMany({});
  const deletedCrawlers = await prisma.crawler.deleteMany({});

  // 4. Delete all non-legal KnowledgeBases (cascades sources, docs, versions, chunks, outbox)
  const deletedKbs = await prisma.knowledgeBase.deleteMany({
    where: { id: { not: LEGAL_KB_ID } },
  });

  console.log('PostgreSQL cleanup complete (Indian Legal Knowledge Base preserved):', {
    deletedCrawlers: deletedCrawlers.count,
    deletedRuns: deletedRuns.count,
    deletedRunPages: deletedRunPages.count,
    deletedPages: deletedPages.count,
    deletedChunks: deletedChunks.count,
    deletedKnowledgeBases: deletedKbs.count,
  });
}

main()
  .catch((err) => {
    console.error('Cleanup failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
