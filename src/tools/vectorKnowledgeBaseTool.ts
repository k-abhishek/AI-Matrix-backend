import { tool } from "@langchain/core/tools";
import { z } from "zod";
import searchService from "../modules/search/search.service";

const knowledgeBaseSchema = z.object({
  query: z
    .string()
    .describe("Search query to find relevant indexed documentation"),
  limit: z.number().int().min(1).max(10).default(5).optional(),
  crawlerName: z
    .string()
    .optional()
    .describe("Optional crawler name to restrict search to a specific indexed site"),
});

/**
 * Creates a strictly workspace-isolated search_knowledge_base tool.
 */
export function createVectorKnowledgeBaseTool(workspaceId: string) {
  return tool(
    async ({ query, limit = 5, crawlerName }) => {
      if (!workspaceId || !workspaceId.trim()) {
        return JSON.stringify({ error: "Workspace context is required for knowledge base search." });
      }
      try {
        const results = await searchService.search({
          query,
          workspaceId,
          limit,
          scoreThreshold: 0.5,
          crawlerName,
        });
        if (results.results.length === 0) {
          return "No relevant documentation or knowledge base records found.";
        }
        return JSON.stringify(
          results.results.map((r, i) => ({
            index: i + 1,
            pageId: r.metadata.pageId,
            crawlerId: r.metadata.crawlerId,
            title: r.metadata.title,
            url: r.metadata.url,
            content: r.content,
            score: r.score,
            untrustedData: true,
          })),
        );
      } catch (err: any) {
        return JSON.stringify({ error: err.message });
      }
    },
    {
      name: "search_knowledge_base",
      description:
        "Search the indexed internal documentation and crawled website database for this workspace.",
      schema: knowledgeBaseSchema,
    },
  );
}

/**
 * Legacy un-scoped export: fails closed when invoked without workspace context.
 */
export const vectorKnowledgeBaseTool = tool(
  async () => {
    return JSON.stringify({
      error: "Permission denied: search_knowledge_base requires an explicit workspaceId.",
    });
  },
  {
    name: "search_knowledge_base",
    description:
      "Search the indexed internal documentation and crawled website database.",
    schema: knowledgeBaseSchema,
  },
);
