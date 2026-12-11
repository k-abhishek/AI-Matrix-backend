import env from '../../config/env';
import { sanitizeCollectionName } from '../../utils/hashing';

export interface CollectionSpec {
  collectionName: string;
  embeddingModel: string;
  vectorDimension: number;
  vectorDistance: 'Cosine' | 'Euclid' | 'Dot';
}

/**
 * Registry mapping (embeddingModel, vectorDimension, vectorDistance) to a shared
 * Qdrant collection name. Never creates one collection per agent or workspace.
 */
export class QdrantCollectionRegistryService {
  private readonly registry = new Map<string, CollectionSpec>();

  constructor() {
    this.register({
      embeddingModel: env.EMBEDDING_MODEL,
      vectorDimension: env.QDRANT_VECTOR_SIZE,
      vectorDistance: (env.QDRANT_DISTANCE as 'Cosine' | 'Euclid' | 'Dot') || 'Cosine',
    });
  }

  getCollectionName(
    embeddingModel = env.EMBEDDING_MODEL,
    vectorDimension = env.QDRANT_VECTOR_SIZE,
    vectorDistance: 'Cosine' | 'Euclid' | 'Dot' = (env.QDRANT_DISTANCE as 'Cosine' | 'Euclid' | 'Dot') || 'Cosine'
  ): string {
    const raw = `kms_${embeddingModel}_${vectorDimension}_${vectorDistance.toLowerCase()}`;
    return sanitizeCollectionName(raw);
  }

  register(spec: Omit<CollectionSpec, 'collectionName'>): CollectionSpec {
    const collectionName = this.getCollectionName(
      spec.embeddingModel,
      spec.vectorDimension,
      spec.vectorDistance
    );
    const fullSpec: CollectionSpec = {
      collectionName,
      ...spec,
    };
    this.registry.set(collectionName, fullSpec);
    return fullSpec;
  }

  resolveForKnowledgeBase(kb: {
    embeddingModel?: string | null;
    vectorDimension?: number | null;
    vectorDistance?: string | null;
    qdrantCollection?: string | null;
  }): CollectionSpec {
    const embeddingModel = kb.embeddingModel || env.EMBEDDING_MODEL;
    const vectorDimension = kb.vectorDimension || env.QDRANT_VECTOR_SIZE;
    const vectorDistance = ((kb.vectorDistance as 'Cosine' | 'Euclid' | 'Dot') ||
      (env.QDRANT_DISTANCE as 'Cosine' | 'Euclid' | 'Dot') ||
      'Cosine');

    return this.register({
      embeddingModel,
      vectorDimension,
      vectorDistance,
    });
  }

  listRegisteredCollections(): CollectionSpec[] {
    return Array.from(this.registry.values());
  }
}

export const qdrantCollectionRegistry = new QdrantCollectionRegistryService();
export default qdrantCollectionRegistry;
