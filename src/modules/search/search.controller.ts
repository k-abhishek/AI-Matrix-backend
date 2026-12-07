import { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getWorkspaceContext } from '../../middleware/auth';
import searchService, { SearchService } from './search.service';

export const searchBodySchema = z.object({
  query: z
    .string()
    .trim()
    .min(1, 'Search query cannot be empty')
    .max(500, 'Search query exceeds maximum length of 500 characters'),
  limit: z.coerce.number().int().min(1).max(100).optional().default(10),
  page: z.coerce.number().int().min(1).optional().default(1),
  collectionName: z.string().trim().min(1).max(255).optional(),
  crawlerName: z.string().trim().min(1).max(255).optional(),
  sources: z.array(z.enum(['company', 'connector', 'web'])).min(1).optional(),
  filters: z
    .object({
      datasource: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1))]).optional(),
      connectionIds: z.array(z.string().trim().min(1)).optional(),
      knowledgeBaseIds: z.array(z.string().trim().min(1)).optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

export class SearchController {
  constructor(private service: SearchService = searchService) {}

  /**
   * POST /api/search
   */
  async search(req: FastifyRequest, reply: FastifyReply) {
    const parsed = searchBodySchema.parse(req.body);
    const { workspaceId, userId, orgRole } = getWorkspaceContext(req);
    const result = await this.service.search({
      ...parsed,
      workspaceId: workspaceId || undefined,
      userId: userId || undefined,
      orgRole: orgRole || undefined,
    });
    return reply.status(200).send({
      success: true,
      data: result,
    });
  }
}

export const searchController = new SearchController();
export default searchController;
