import { tool } from "@langchain/core/tools";
import { z } from "zod";
import webSearchService from "../services/webSearch.service";

export const webSearchTool = tool(
  async ({
    query,
    numResults = 5,
    type = "auto",
    includeDomains,
    excludeDomains,
    startPublishedDate,
    endPublishedDate,
  }) => {
    const response = await webSearchService.search({
      query,
      numResults,
      type,
      includeDomains,
      excludeDomains,
      startPublishedDate,
      endPublishedDate,
    });

    if (response.error) {
      return JSON.stringify({ error: response.error });
    }

    if (response.results.length === 0) {
      return "No web search results found for this query.";
    }

    return JSON.stringify(
      response.results.map((r, i) => ({
        index: i + 1,
        title: r.title,
        url: r.url,
        publishedDate: r.publishedDate,
        author: r.author,
        content: r.content,
        score: r.score || undefined,
      })),
    );
  },
  {
    name: "web_search",
    description:
      "Search the live web using Exa to find up-to-date information, articles, documentation, and external sources.",
    schema: z.object({
      query: z.string().min(1).describe("The web search query"),
      numResults: z
        .number()
        .int()
        .min(1)
        .max(10)
        .default(5)
        .optional()
        .describe("Number of search results to return (1-10, default 5)"),
      type: z
        .enum(["auto", "neural", "keyword", "fast"])
        .default("auto")
        .optional()
        .describe("Exa search mode (default: auto)"),
      includeDomains: z
        .array(z.string())
        .optional()
        .describe("Optional list of domains to restrict results to"),
      excludeDomains: z
        .array(z.string())
        .optional()
        .describe("Optional list of domains to exclude from results"),
      startPublishedDate: z
        .string()
        .optional()
        .describe("Optional ISO 8601 start date filter (e.g. 2025-01-01)"),
      endPublishedDate: z
        .string()
        .optional()
        .describe("Optional ISO 8601 end date filter (e.g. 2025-12-31)"),
    }),
  },
);
