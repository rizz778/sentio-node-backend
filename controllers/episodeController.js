import mongoose from "mongoose";
import Episode from "../models/Episode.js";
import User from "../models/User.js";

/**
 * Computes cosine similarity between two float vectors.
 */
function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecB.length === 0) {
    return 0;
  }
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  const len = Math.min(vecA.length, vecB.length);

  for (let i = 0; i < len; i++) {
    dotProduct += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }

  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Resolves a raw user id (Google UID or string) to a valid MongoDB ObjectId.
 */
async function resolveUserId(rawId) {
  if (!rawId) return null;
  if (mongoose.Types.ObjectId.isValid(rawId)) {
    return new mongoose.Types.ObjectId(rawId);
  }
  const user = await User.findOne({ googleId: String(rawId) }).select("_id");
  return user ? user._id : null;
}

/**
 * POST /api/episodes
 * Creates and stores a new structured episodic memory with vector embedding.
 */
export const createEpisode = async (req, res) => {
  try {
    const rawUserId = req.user?.id || req.user?._id || req.body.userId;
    const userId = await resolveUserId(rawUserId);

    if (!userId) {
      return res.status(401).json({ success: false, message: "Valid user identity is required" });
    }

    const {
      sessionId,
      eventType = "general",
      eventSummary,
      dominantEmotions = [],
      peakDistressScore = 0,
      peopleMentioned = [],
      copingAttempted = "",
      resolutionStatus = "unresolved",
      embedding = [],
      timestamp,
    } = req.body;

    if (!eventSummary || typeof eventSummary !== "string" || !eventSummary.trim()) {
      return res.status(400).json({ success: false, message: "eventSummary is required" });
    }

    let sessionObjectId = null;
    if (sessionId && mongoose.Types.ObjectId.isValid(sessionId)) {
      sessionObjectId = new mongoose.Types.ObjectId(sessionId);
    }

    const episode = new Episode({
      user: userId,
      session: sessionObjectId,
      eventType,
      eventSummary: eventSummary.trim(),
      dominantEmotions: Array.isArray(dominantEmotions) ? dominantEmotions : [],
      peakDistressScore: typeof peakDistressScore === "number" ? Math.max(0, Math.min(10, peakDistressScore)) : 0,
      peopleMentioned: Array.isArray(peopleMentioned) ? peopleMentioned : [],
      copingAttempted: typeof copingAttempted === "string" ? copingAttempted.trim() : "",
      resolutionStatus: ["unresolved", "resolved", "ongoing"].includes(resolutionStatus)
        ? resolutionStatus
        : "unresolved",
      embedding: Array.isArray(embedding) ? embedding : [],
      timestamp: timestamp ? new Date(timestamp) : new Date(),
    });

    await episode.save();

    console.log(
      `[EpisodeController] 💾 Saved episodic memory for user ${userId} (${episode.eventType}): "${episode.eventSummary.slice(0, 50)}..."`
    );

    return res.status(201).json({
      success: true,
      message: "Episode created successfully",
      episode,
    });
  } catch (error) {
    console.error("[EpisodeController] Error creating episode:", error);
    return res.status(500).json({ success: false, message: "Server Error", error: error.message });
  }
};

/**
 * GET /api/episodes
 * Retrieves episodic memories for the authenticated user with optional status filter.
 * Query params:
 *   status: "unresolved" | "resolved" | "ongoing" | "all" (default: "all")
 *   limit: integer (default: 5, max: 50)
 */
export const getUserEpisodes = async (req, res) => {
  try {
    const rawUserId = req.user?.id || req.user?._id || req.query.userId;
    const userId = await resolveUserId(rawUserId);

    if (!userId) {
      return res.status(401).json({ success: false, message: "Valid user identity is required" });
    }

    const { status, limit = 5 } = req.query;
    const maxLimit = Math.min(Math.max(1, parseInt(limit, 10) || 5), 50);

    const query = { user: userId };
    if (status === "open") {
      query.resolutionStatus = { $in: ["unresolved", "ongoing"] };
    } else if (status && status !== "all" && ["unresolved", "resolved", "ongoing"].includes(status)) {
      query.resolutionStatus = status;
    }

    const episodes = await Episode.find(query)
      .select("-embedding") // Exclude bulky raw embedding array from list responses
      .sort({ timestamp: -1 })
      .limit(maxLimit)
      .lean();

    return res.status(200).json({
      success: true,
      count: episodes.length,
      episodes,
    });
  } catch (error) {
    console.error("[EpisodeController] Error fetching episodes:", error);
    return res.status(500).json({ success: false, message: "Server Error", error: error.message });
  }
};

const VALID_EVENT_TYPES = ["conflict", "milestone", "anxiety_spike", "breakthrough", "daily_stressor", "general"];
const VALID_STATUSES = ["unresolved", "resolved", "ongoing"];
const VECTOR_INDEX_NAME = "episode_vector_index";
const ATLAS_SYNC_GRACE_MS = 15000;

let cachedVectorIndexState = { ready: null, checkedAt: 0 };

/**
 * Checks (and briefly caches) whether Atlas Search index `episode_vector_index` is queryable.
 */
export async function isAtlasVectorIndexReady() {
  const now = Date.now();
  const ttl = cachedVectorIndexState.ready ? 60000 : 10000;
  if (cachedVectorIndexState.ready !== null && now - cachedVectorIndexState.checkedAt < ttl) {
    return cachedVectorIndexState.ready;
  }
  try {
    const indexes = await Episode.collection.listSearchIndexes(VECTOR_INDEX_NAME).toArray();
    const match = indexes.find((idx) => idx.name === VECTOR_INDEX_NAME);
    const ready = Boolean(match && (match.queryable === true || match.status === "READY"));
    cachedVectorIndexState = { ready, checkedAt: now };
    return ready;
  } catch (_) {
    cachedVectorIndexState = { ready: false, checkedAt: now };
    return false;
  }
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Builds MQL filters for Atlas $vectorSearch.filter (equality/range only)
 * and full MongoDB queries (including regex for peopleMentioned).
 */
function buildEpisodeFilters(userId, { startDate, endDate, eventType, person, status } = {}) {
  const atlasFilter = { user: userId };
  const mongoFilter = { user: userId };

  const tsFilter = {};
  if (startDate) {
    const start = new Date(startDate);
    if (!Number.isNaN(start.getTime())) {
      tsFilter.$gte = start;
    }
  }
  if (endDate) {
    const endStr = String(endDate).trim();
    const end = /^\d{4}-\d{2}-\d{2}$/.test(endStr)
      ? new Date(`${endStr}T23:59:59.999Z`)
      : new Date(endStr);
    if (!Number.isNaN(end.getTime())) {
      tsFilter.$lte = end;
    }
  }
  if (Object.keys(tsFilter).length > 0) {
    atlasFilter.timestamp = tsFilter;
    mongoFilter.timestamp = tsFilter;
  }

  if (eventType && VALID_EVENT_TYPES.includes(eventType)) {
    atlasFilter.eventType = eventType;
    mongoFilter.eventType = eventType;
  }

  if (status && status !== "all" && VALID_STATUSES.includes(status)) {
    atlasFilter.resolutionStatus = status;
    mongoFilter.resolutionStatus = status;
  }

  let personRegex = null;
  if (person && typeof person === "string" && person.trim()) {
    personRegex = new RegExp(escapeRegex(person.trim()), "i");
    mongoFilter.$or = [
      { peopleMentioned: personRegex },
      { eventSummary: personRegex },
    ];
  }

  return { atlasFilter, mongoFilter, personRegex };
}

/**
 * POST /api/episodes/search
 * Searches a user's episodic memories using hybrid vector similarity + metadata filters
 * (date range, eventType, person, resolutionStatus, minScore).
 * Supports pure metadata/date-range queries when queryVector is omitted.
 */
export const searchEpisodes = async (req, res) => {
  const searchStartedAt = process.hrtime.bigint();
  const elapsedMs = () => Number(process.hrtime.bigint() - searchStartedAt) / 1e6;
  try {
    const rawUserId = req.user?.id || req.user?._id || req.body.userId;
    const userId = await resolveUserId(rawUserId);

    if (!userId) {
      return res.status(401).json({ success: false, message: "Valid user identity is required" });
    }

    const {
      queryVector,
      limit = 3,
      startDate,
      endDate,
      eventType,
      person,
      status,
      minScore = 0,
    } = req.body;
    const maxResults = Math.min(Math.max(1, parseInt(limit, 10) || 3), 10);
    const hasVector = Array.isArray(queryVector) && queryVector.length > 0;
    const hasFilters = Boolean(startDate || endDate || eventType || person || (status && status !== "all"));
    const numericMinScore = typeof minScore === "number" ? minScore : parseFloat(minScore) || 0;

    if (!hasVector && !hasFilters) {
      return res.status(400).json({
        success: false,
        message: "Provide queryVector or at least one metadata filter (startDate, endDate, eventType, person, status)",
      });
    }

    const { atlasFilter, mongoFilter, personRegex } = buildEpisodeFilters(userId, {
      startDate,
      endDate,
      eventType,
      person,
      status,
    });

    // 0. Pure metadata / date-range lookup when no semantic query vector was sent
    if (!hasVector) {
      const matches = await Episode.find(mongoFilter)
        .select("-embedding")
        .sort({ timestamp: -1 })
        .limit(maxResults)
        .lean();

      const durationMs = Number(elapsedMs().toFixed(2));
      console.log(
        `[EpisodeController] 📅 Metadata search for user ${userId}: found ${matches.length} matches in ${durationMs}ms`
      );
      return res.status(200).json({
        success: true,
        count: matches.length,
        matches,
        engine: "metadata_filter",
        durationMs,
      });
    }

    // 1. Try native MongoDB Atlas $vectorSearch aggregation stage when index is queryable
    const atlasReady = await isAtlasVectorIndexReady();
    if (atlasReady) {
      try {
        const candidateLimit = personRegex || numericMinScore > 0 ? Math.max(maxResults * 4, 20) : maxResults;
        const pipeline = [
          {
            $vectorSearch: {
              index: VECTOR_INDEX_NAME,
              path: "embedding",
              queryVector: queryVector,
              numCandidates: Math.max(50, candidateLimit * 5),
              limit: candidateLimit,
              filter: atlasFilter,
            },
          },
          {
            $project: {
              embedding: 0,
              _vsScore: { $meta: "vectorSearchScore" },
            },
          },
          {
            // Normalize Atlas cosine score [0, 1] back to raw cosine [-1, 1] to match fallback minScore
            $addFields: {
              score: { $round: [{ $subtract: [{ $multiply: ["$_vsScore", 2] }, 1] }, 4] },
            },
          },
          {
            $project: {
              _vsScore: 0,
            },
          },
        ];

        if (personRegex) {
          pipeline.push({
            $match: {
              $or: [
                { peopleMentioned: personRegex },
                { eventSummary: personRegex },
              ],
            },
          });
        }
        if (numericMinScore > 0) {
          pipeline.push({ $match: { score: { $gte: numericMinScore } } });
        }
        pipeline.push({ $limit: maxResults });

        const atlasMatches = await Episode.aggregate(pipeline);

        if (Array.isArray(atlasMatches) && atlasMatches.length > 0) {
          const durationMs = Number(elapsedMs().toFixed(2));
          console.log(
            `[EpisodeController] 🔍 Atlas $vectorSearch for user ${userId}: found ${atlasMatches.length} matches in ${durationMs}ms (top score: ${atlasMatches[0]?.score ?? 0})`
          );
          return res.status(200).json({
            success: true,
            count: atlasMatches.length,
            matches: atlasMatches,
            engine: "atlas_vector_search",
            durationMs,
          });
        }

        // Atlas returned 0 matches: only fall back to MongoDB scan if new docs were just written
        // (Atlas mongot sync lag); otherwise treat 0 matches as authoritative.
        const hasFreshDocs = await Episode.exists({
          user: userId,
          "embedding.0": { $exists: true },
          createdAt: { $gte: new Date(Date.now() - ATLAS_SYNC_GRACE_MS) },
        });
        if (!hasFreshDocs) {
          const durationMs = Number(elapsedMs().toFixed(2));
          console.log(
            `[EpisodeController] 🔍 Atlas $vectorSearch for user ${userId}: found 0 matches in ${durationMs}ms`
          );
          return res.status(200).json({
            success: true,
            count: 0,
            matches: [],
            engine: "atlas_vector_search",
            durationMs,
          });
        }
        console.log(
          `[EpisodeController] ⏳ Atlas $vectorSearch returned 0 matches while recent docs are syncing; using fallback.`
        );
      } catch (atlasErr) {
        console.warn(
          `[EpisodeController] Atlas $vectorSearch unavailable (${atlasErr.message}). Falling back to in-memory cosine similarity.`
        );
      }
    }

    // 2. Fallback: Query user's filtered episodes and compute cosine similarity in-memory
    const userEpisodes = await Episode.find({
      ...mongoFilter,
      "embedding.0": { $exists: true },
    }).lean();

    if (!userEpisodes || userEpisodes.length === 0) {
      return res.status(200).json({
        success: true,
        count: 0,
        matches: [],
        engine: "in_memory_fallback",
        durationMs: Number(elapsedMs().toFixed(2)),
      });
    }

    // Compute cosine similarity score for each matching episode
    let scored = userEpisodes.map((ep) => {
      const score = cosineSimilarity(queryVector, ep.embedding);
      const { embedding, ...cleaned } = ep;
      return {
        ...cleaned,
        score: Number(score.toFixed(4)),
      };
    });

    if (numericMinScore > 0) {
      scored = scored.filter((ep) => ep.score >= numericMinScore);
    }

    // Sort by similarity score descending
    scored.sort((a, b) => b.score - a.score);
    const topMatches = scored.slice(0, maxResults);
    const durationMs = Number(elapsedMs().toFixed(2));

    console.log(
      `[EpisodeController] 🔍 In-memory cosine search for user ${userId}: found ${topMatches.length} matches across ${userEpisodes.length} episodes in ${durationMs}ms (top score: ${topMatches[0]?.score ?? 0})`
    );

    return res.status(200).json({
      success: true,
      count: topMatches.length,
      matches: topMatches,
      engine: "in_memory_fallback",
      durationMs,
    });
  } catch (error) {
    console.error("[EpisodeController] Error searching episodes:", error);
    return res.status(500).json({ success: false, message: "Server Error", error: error.message });
  }
};

/**
 * PATCH /api/episodes/:episodeId
 * Updates an episode's therapeutic status (e.g. marking unresolved issues as resolved,
 * or updating coping strategies attempted).
 */
export const updateEpisode = async (req, res) => {
  try {
    const rawUserId = req.user?.id || req.user?._id || req.body.userId;
    const userId = await resolveUserId(rawUserId);
    const { episodeId } = req.params;

    if (!userId) {
      return res.status(401).json({ success: false, message: "Valid user identity is required" });
    }

    if (!mongoose.Types.ObjectId.isValid(episodeId)) {
      return res.status(400).json({ success: false, message: "Invalid episode ID format" });
    }

    const { resolutionStatus, copingAttempted, eventSummary, embedding } = req.body;
    const updateData = {};

    if (resolutionStatus !== undefined) {
      if (!["unresolved", "resolved", "ongoing"].includes(resolutionStatus)) {
        return res.status(400).json({
          success: false,
          message: "Invalid resolutionStatus. Must be 'unresolved', 'resolved', or 'ongoing'",
        });
      }
      updateData.resolutionStatus = resolutionStatus;
    }

    if (copingAttempted !== undefined && typeof copingAttempted === "string") {
      updateData.copingAttempted = copingAttempted.trim();
    }

    if (eventSummary !== undefined && typeof eventSummary === "string" && eventSummary.trim()) {
      updateData.eventSummary = eventSummary.trim().slice(0, 1000);
    }

    if (Array.isArray(embedding) && embedding.length > 0) {
      updateData.embedding = embedding;
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({
        success: false,
        message: "No valid fields provided to update (allowed: resolutionStatus, copingAttempted, eventSummary, embedding)",
      });
    }

    const updated = await Episode.findOneAndUpdate(
      { _id: episodeId, user: userId },
      { $set: updateData },
      { new: true }
    ).select("-embedding");

    if (!updated) {
      return res.status(404).json({ success: false, message: "Episode not found or unauthorized" });
    }

    console.log(`[EpisodeController] ✏️ Updated episode ${episodeId} for user ${userId}:`, updateData);

    return res.status(200).json({
      success: true,
      message: "Episode updated successfully",
      episode: updated,
    });
  } catch (error) {
    console.error("[EpisodeController] Error updating episode:", error);
    return res.status(500).json({ success: false, message: "Server Error", error: error.message });
  }
};
