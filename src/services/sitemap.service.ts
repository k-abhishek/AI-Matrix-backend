import { XMLParser } from 'fast-xml-parser';
import { validateSafeUrl, normalizeUrl, matchesPatterns } from '../utils/url';
import logger from '../lib/logger';
import { SitemapEntry, ParseSitemapOptions } from '../types';

export class SitemapService {
  private parser: XMLParser;

  constructor() {
    this.parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      trimValues: true,
      parseTagValue: false,
    });
  }

  /**
   * Extracts the first valid origin URL from an inline sitemap XML string.
   */
  extractBaseUrlFromXml(xmlData: string): string | null {
    try {
      const parsed = this.parser.parse(xmlData);
      const urlNode = parsed?.urlset?.url;
      const firstUrl = Array.isArray(urlNode) ? urlNode[0]?.loc : urlNode?.loc;
      if (firstUrl) {
        return new URL(String(firstUrl).trim()).origin;
      }
      const smNode = parsed?.sitemapindex?.sitemap;
      const firstSm = Array.isArray(smNode) ? smNode[0]?.loc : smNode?.loc;
      if (firstSm) {
        return new URL(String(firstSm).trim()).origin;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Parses an inline XML sitemap string (and recursively fetches any child sitemaps if <sitemapindex>).
   */
  async parseXmlString(
    xmlData: string,
    options: ParseSitemapOptions = {}
  ): Promise<SitemapEntry[]> {
    const visitedSitemaps = new Set<string>();
    const discoveredUrls = new Map<string, SitemapEntry>();

    await this.processXmlContent(
      xmlData,
      'inline://sitemap.xml',
      options,
      discoveredUrls,
      visitedSitemaps,
      0
    );

    const result = Array.from(discoveredUrls.values());
    logger.info(`Discovered ${result.length} URLs from inline sitemap XML`);
    return result;
  }

  /**
   * Fetches and recursively parses a sitemap or sitemap index.
   */
  async fetchAndParse(
    sitemapUrl: string,
    options: ParseSitemapOptions = {}
  ): Promise<SitemapEntry[]> {
    const visitedSitemaps = new Set<string>();
    const discoveredUrls = new Map<string, SitemapEntry>();

    await this.fetchAndProcessUrl(sitemapUrl, options, discoveredUrls, visitedSitemaps, 0);

    const result = Array.from(discoveredUrls.values());
    logger.info(`Discovered ${result.length} URLs from sitemap ${sitemapUrl}`);
    return result;
  }

  private async fetchAndProcessUrl(
    currentUrl: string,
    options: ParseSitemapOptions,
    discoveredUrls: Map<string, SitemapEntry>,
    visitedSitemaps: Set<string>,
    depth: number
  ): Promise<void> {
    const { allowedHosts = [], maxPages = 1000, timeoutMs = 15000 } = options;

    if (depth > 5 || visitedSitemaps.has(currentUrl) || discoveredUrls.size >= maxPages) {
      return;
    }
    visitedSitemaps.add(currentUrl);
    logger.debug(`Fetching sitemap: ${currentUrl}`, { depth });

    let xmlData: string;
    try {
      validateSafeUrl(currentUrl, allowedHosts);

      const response = await fetch(currentUrl, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'User-Agent': 'WebsiteCrawler/1.0',
          Accept: 'application/xml, text/xml, */*',
        },
      });

      if (!response.ok) {
        logger.warn(`Failed to fetch sitemap: ${currentUrl} (Status: ${response.status})`);
        return;
      }

      xmlData = await response.text();
    } catch (err) {
      logger.warn(`Error fetching sitemap ${currentUrl}: ${(err as Error).message}`);
      return;
    }

    await this.processXmlContent(
      xmlData,
      currentUrl,
      options,
      discoveredUrls,
      visitedSitemaps,
      depth
    );
  }

  private async processXmlContent(
    xmlData: string,
    sourceLabel: string,
    options: ParseSitemapOptions,
    discoveredUrls: Map<string, SitemapEntry>,
    visitedSitemaps: Set<string>,
    depth: number
  ): Promise<void> {
    const {
      allowedHosts = [],
      includePatterns = [],
      excludePatterns = [],
      maxPages = 1000,
    } = options;

    let parsed: any;
    try {
      parsed = this.parser.parse(xmlData);
    } catch (err) {
      logger.warn(`Malformed XML in sitemap ${sourceLabel}: ${(err as Error).message}`);
      return;
    }

    if (!parsed || typeof parsed !== 'object') {
      return;
    }

    // 1. Sitemap Index (<sitemapindex>)
    if (parsed.sitemapindex && parsed.sitemapindex.sitemap) {
      const sitemaps = Array.isArray(parsed.sitemapindex.sitemap)
        ? parsed.sitemapindex.sitemap
        : [parsed.sitemapindex.sitemap];

      for (const sm of sitemaps) {
        if (discoveredUrls.size >= maxPages) break;
        const loc = sm.loc ? String(sm.loc).trim() : null;
        if (loc) {
          const normalizedSitemap = normalizeUrl(loc);
          if (normalizedSitemap && !visitedSitemaps.has(normalizedSitemap)) {
            await this.fetchAndProcessUrl(
              normalizedSitemap,
              options,
              discoveredUrls,
              visitedSitemaps,
              depth + 1
            );
          }
        }
      }
      return;
    }

    // 2. Standard Sitemap (<urlset>)
    if (parsed.urlset && parsed.urlset.url) {
      const urls = Array.isArray(parsed.urlset.url) ? parsed.urlset.url : [parsed.urlset.url];

      for (const item of urls) {
        if (discoveredUrls.size >= maxPages) break;
        const loc = item.loc ? String(item.loc).trim() : null;
        if (!loc) continue;

        const normalized = normalizeUrl(loc);
        if (!normalized || discoveredUrls.has(normalized)) continue;

        try {
          validateSafeUrl(normalized, allowedHosts);
        } catch {
          continue;
        }

        if (!matchesPatterns(normalized, includePatterns, excludePatterns)) {
          continue;
        }

        discoveredUrls.set(normalized, {
          url: normalized,
          lastmod: item.lastmod ? String(item.lastmod).trim() : undefined,
          changefreq: item.changefreq ? String(item.changefreq).trim() : undefined,
          priority: item.priority ? parseFloat(String(item.priority)) : undefined,
        });
      }
    }
  }
}

export const sitemapService = new SitemapService();
export default sitemapService;
export { SitemapEntry, ParseSitemapOptions };
