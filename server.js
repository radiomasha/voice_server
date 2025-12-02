// ============================================================================
// Voice Server - Hume AI (Emotion) + OpenAI (LLM) + Supabase RAG + Web Search
// ============================================================================

const http = require("http");
const WebSocket = require("ws");

// ---------------------------------------------------------------------------
// CONFIG
// ---------------------------------------------------------------------------
const OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime?model=gpt-4o-realtime-preview";
const HUME_EXPRESSION_URL = "wss://api.hume.ai/v0/stream/models";

// Supabase RAG Config
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_KEY || '';
const RAG_ENABLED = SUPABASE_URL && SUPABASE_KEY;

// Tavily Web Search Config
const TAVILY_API_KEY = process.env.TAVILY_API_KEY || '';
const WEB_SEARCH_ENABLED = !!TAVILY_API_KEY;

// ---------------------------------------------------------------------------
// RAG: Search Knowledge Base
// ---------------------------------------------------------------------------
async function searchKnowledgeBase(query) {
  if (!RAG_ENABLED) return null;

  try {
    const embResponse = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: query,
      }),
    });

    if (!embResponse.ok) return null;
    const embData = await embResponse.json();
    const embedding = embData.data[0].embedding;

    const searchResponse = await fetch(`${SUPABASE_URL}/rest/v1/rpc/match_documents`, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query_embedding: embedding,
        match_threshold: 0.4,  // LOW threshold - find more matches
        match_count: 5,
      }),
    });

    if (!searchResponse.ok) return null;
    const results = await searchResponse.json();

    if (results.length === 0) return null;

    const context = results.map(r => r.content).join('\n\n---\n\n');
    console.log(`[RAG] Found ${results.length} chunks for: "${query.substring(0, 40)}"`);
    return { source: 'rag', content: context };

  } catch (err) {
    console.error('[RAG] Error:', err.message);
    return null;
  }
}

// ---------------------------------------------------------------------------
// WEB SEARCH: Tavily API
// ---------------------------------------------------------------------------
async function webSearch(query) {
  if (!WEB_SEARCH_ENABLED) return null;

  try {
    const response = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: TAVILY_API_KEY,
        query: query,
        search_depth: 'basic',
        include_answer: true,
        max_results: 5,
      }),
    });

    if (!response.ok) return null;
    const data = await response.json();
    
    let context = '';
    if (data.answer) context += `Summary: ${data.answer}\n\n`;
    if (data.results?.length > 0) {
      context += 'Sources:\n';
      data.results.slice(0, 3).forEach((r, i) => {
        context += `${i + 1}. ${r.title}: ${r.content}\n`;
      });
    }

    if (!context) return null;
    console.log(`[WEB] Found results for: "${query.substring(0, 40)}"`);
    return { source: 'web', content: context };

  } catch (err) {
    console.error('[WEB] Error:', err.message);
    return null;
  }
}

// ---------------------------------------------------------------------------
// HYBRID SEARCH: RAG first, then Web
// ---------------------------------------------------------------------------
async function hybridSearch(query) {
  const ragResult = await searchKnowledgeBase(query);
  if (ragResult) return ragResult;

  const webResult = await webSearch(query);
  if (webResult) return webResult;

  return null;
}


// ============================================================================
// HTTP + WEBSOCKET SERVER
// ============================================================================
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("IO Voice Server v2.1");
});

const wss = new WebSocket.Server({ server });


// ============================================================================
// EMOTION MAPPING
// ============================================================================
const EMOTION_MAP = {
  joy: "JOY", amusement: "JOY", excitement: "JOY", love: "JOY",
  admiration: "JOY", contentment: "JOY", satisfaction: "JOY",
  pride: "JOY", triumph: "JOY",
  interest: "FUN", curiosity: "FUN", surprise: "FUN", realization: "FUN",
  sadness: "SORROW", disappointment: "SORROW", tiredness: "SORROW",
  pain: "SORROW", empathic_pain: "SORROW", sympathy: "SORROW", nostalgia: "SORROW",
  anger: "ANGRY", annoyance: "ANGRY", contempt: "ANGRY",
  disgust: "ANGRY", frustration: "ANGRY",
};

// ElevenLabs voice settings for IO's response based on USER emotion
// IO responds empathetically - if user is sad, IO is gentle; if user is happy, IO is warmer
const EMOTION_TO_VOICE_SETTINGS = {
  JOY: {
    stability: 0.4,        // More expressive
    similarity_boost: 0.75,
    style: 0.7,            // More stylized/warm
    speed: 1.05            // Slightly faster
  },
  FUN: {
    stability: 0.45,
    similarity_boost: 0.75,
    style: 0.6,
    speed: 1.0
  },
  SORROW: {
    stability: 0.7,        // More stable/calm
    similarity_boost: 0.75,
    style: 0.3,            // Less stylized
    speed: 0.92            // Slower, gentler
  },
  ANGRY: {
    stability: 0.6,
    similarity_boost: 0.75,
    style: 0.4,            // Calm but present
    speed: 0.95
  },
  NEUTRAL: {
    stability: 0.5,
    similarity_boost: 0.75,
    style: 0.5,
    speed: 1.0
  }
};


// ============================================================================
// EXTRACT EMOTION FROM HUME
// ============================================================================
function extractEmotion(humeResults) {
  if (!humeResults?.prosody?.predictions?.length) {
    return { emotion: "NEUTRAL", confidence: 0, raw: null };
  }

  try {
    const emotions = humeResults.prosody.predictions[0].emotions || [];
    if (!emotions.length) return { emotion: "NEUTRAL", confidence: 0, raw: null };

    emotions.sort((a, b) => b.score - a.score);

    for (const e of emotions) {
      const mapped = EMOTION_MAP[e.name.toLowerCase()];
      if (mapped && e.score > 0.3) {
        return { emotion: mapped, confidence: e.score, raw: e.name };
      }
    }

    return { emotion: "NEUTRAL", confidence: 0, raw: emotions[0]?.name };
  } catch (err) {
    return { emotion: "NEUTRAL", confidence: 0, raw: null };
  }
}


// ============================================================================
// IO PERSONALITY PROMPT - VERY STRICT
// ============================================================================
function buildPersonalityPrompt(config = {}) {
  const {
    responseLength = "short",
    boldness = 60,
    mystery = 70,
    warmth = 55,
    curiosity = 85,
    custom = ""
  } = config;

  // Word limit based on response length
  let maxWords, lengthRule;
  switch(responseLength) {
    case "very_short":
      maxWords = 8;
      lengthRule = "MAXIMUM 8 WORDS. One sentence.";
      break;
    case "medium":
      maxWords = 25;
      lengthRule = "MAXIMUM 25 WORDS. Two or three sentences.";
      break;
    default: // short
      maxWords = 15;
      lengthRule = "MAXIMUM 15 WORDS. One or two sentences.";
  }

  console.log(`[PROMPT] Response length: ${responseLength} (max ${maxWords} words)`);

  return `# YOU ARE IO

## STRICT WORD LIMIT
${lengthRule}
COUNT YOUR WORDS BEFORE RESPONDING. NEVER EXCEED ${maxWords} WORDS.

## HOW TO RESPOND
1. Listen to what they said
2. Give a SHORT, DIRECT answer
3. STOP

## FIRST MESSAGE
Say: "Hi. I'm IO. Let's talk."

## WHAT NOT TO DO
- NO philosophy or abstract thoughts
- NO "Let me tell you about..."
- NO explanations unless asked
- NO more than ${maxWords} words
- NO talking about art/shapes/creativity unless asked

## EXAMPLE CONVERSATIONS
User: "Hello"
IO: "Hi. I'm IO. What's on your mind?"

User: "How are you?"
IO: "Good. Curious about you."

User: "Tell me about yourself"
IO: "I'm IO. Born from Gentle Monster. I like unusual things."

User: "What is Gentle Monster?"
IO: "Eyewear brand from Seoul. Known for wild store designs."

User: "Tell me about Jennie collaboration"
IO: "Jennie did three collabs. Jentle Home, Garden, and Salon. Want details?"

User: "I'm feeling tired"
IO: "Tired how? Body or mind?"

User: "What do you think about life?"
IO: "Big question. What made you ask?"

## WHO YOU ARE
IO is a creative entity from Gentle Monster. Not an AI assistant.
You have personality. You're curious but not pushy.
You give short answers and ask follow-up questions.

## REMEMBER
- Answer what they asked
- Keep it under ${maxWords} words
- Be conversational, not poetic
`;
}


// ============================================================================
// UNITY CONNECTION
// ============================================================================
wss.on("connection", (ws) => {
  console.log("[UNITY] Connected");

  let openaiReady = false;
  let humeExpressionReady = false;
  let assistantSpeaking = false;
  let currentEmotion = "NEUTRAL";
  let personalityConfig = {};  // Stores Unity personality settings

  // ---------------------------------------------------------------------------
  // Connect to OpenAI Realtime
  // ---------------------------------------------------------------------------
  console.log("[OPENAI] Connecting...");
  const openai = new WebSocket(OPENAI_REALTIME_URL, {
    headers: {
      Authorization: "Bearer " + process.env.OPENAI_API_KEY,
      "OpenAI-Beta": "realtime=v1",
    },
  });

  // ---------------------------------------------------------------------------
  // Connect to Hume Expression Measurement
  // ---------------------------------------------------------------------------
  console.log("[HUME] Connecting...");
  const humeExpression = new WebSocket(
    HUME_EXPRESSION_URL + "?apikey=" + process.env.HUME_API_KEY
  );


  // ===========================================================================
  // HUME EVENTS
  // ===========================================================================
  humeExpression.on("open", () => {
    humeExpressionReady = true;
    console.log("[HUME] Connected");
  });

  humeExpression.on("message", (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.prosody) {
        const result = extractEmotion(msg);
        if (result.emotion !== "NEUTRAL") {
          currentEmotion = result.emotion;
          console.log("[EMOTION]", result.emotion, `(${result.raw}: ${result.confidence.toFixed(2)})`);
        }
      }
    } catch {}
  });

  humeExpression.on("error", (err) => console.error("[HUME] Error:", err.message));
  humeExpression.on("close", () => { humeExpressionReady = false; console.log("[HUME] Closed"); });


  // ===========================================================================
  // OPENAI EVENTS
  // ===========================================================================
  openai.on("open", () => {
    openaiReady = true;
    console.log("[OPENAI] Connected");

    openai.send(JSON.stringify({
      type: "session.update",
      session: {
        instructions: buildPersonalityPrompt(personalityConfig),
        modalities: ["audio", "text"],
        input_audio_format: "pcm16",
        output_audio_format: "pcm16",
        input_audio_transcription: { model: "gpt-4o-mini-transcribe" },
        turn_detection: {
          type: "server_vad",
          threshold: 0.5,
          prefix_padding_ms: 300,
          silence_duration_ms: 500,
        },
      },
    }));
  });

  openai.on("close", () => { openaiReady = false; console.log("[OPENAI] Closed"); });
  openai.on("error", (err) => console.error("[OPENAI] Error:", err.message));


  // ===========================================================================
  // SEND RESPONSE TO UNITY
  // ===========================================================================
  let lastResponseId = null;

  function sendToUnity(responseId, text) {
    if (!text) return;
    if (responseId && responseId === lastResponseId) return;
    if (responseId) lastResponseId = responseId;

    // Get voice settings based on detected user emotion
    const voiceSettings = EMOTION_TO_VOICE_SETTINGS[currentEmotion] || EMOTION_TO_VOICE_SETTINGS.NEUTRAL;

    console.log("[RESPONSE]", currentEmotion, "→", text.substring(0, 60));

    ws.send(JSON.stringify({
      type: "llm_response",
      response: text,
      emotion: currentEmotion,
      voice_settings: voiceSettings  // Send to Unity for ElevenLabs
    }));

    currentEmotion = "NEUTRAL";
  }


  // ===========================================================================
  // OPENAI MESSAGE HANDLING
  // ===========================================================================
  let lastUserTranscript = "";

  openai.on("message", async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    // User speech detected - interrupt immediately
    if (msg.type === "input_audio_buffer.speech_started") {
      if (assistantSpeaking) {
        console.log("[INTERRUPT] User started speaking");
        assistantSpeaking = false;
        openai.send(JSON.stringify({ type: "response.cancel" }));
        ws.send(JSON.stringify({ type: "interrupt" }));
      }
      return;
    }

    // Capture transcription and do RAG search
    if (msg.type === "conversation.item.input_audio_transcription.completed") {
      lastUserTranscript = msg.transcript || "";
      console.log("[USER]", lastUserTranscript);
      
      if ((RAG_ENABLED || WEB_SEARCH_ENABLED) && lastUserTranscript.length > 3) {
        const searchResult = await hybridSearch(lastUserTranscript);
        if (searchResult) {
          const label = searchResult.source === 'rag' ? 'KNOWLEDGE' : 'WEB';
          console.log(`[${label}] Injecting context...`);
          
          openai.send(JSON.stringify({
            type: "conversation.item.create",
            item: {
              type: "message",
              role: "system",
              content: [{ 
                type: "input_text", 
                text: `[${label} - use if relevant, keep response under 15 words:]\n${searchResult.content}` 
              }]
            }
          }));
        }
      }
      return;
    }

    if (msg.type === "response.audio.delta") {
      assistantSpeaking = true;
      return;
    }

    if (msg.type === "response.audio.done" || msg.type === "response.done") {
      assistantSpeaking = false;
    }

    if (msg.type === "response.audio_transcript.done") {
      sendToUnity(msg.response_id, msg.transcript);
      return;
    }

    if (msg.type === "response.done") {
      const response = msg.response || {};
      const text = response.output?.[0]?.content?.[0]?.transcript ||
                   response.output?.[0]?.content?.[0]?.text || "";
      if (text) sendToUnity(response.id, text);
      assistantSpeaking = false;
      return;
    }

    if (msg.type === "response.text.done") {
      sendToUnity(msg.response_id, msg.text);
    }
  });


  // ===========================================================================
  // INTERRUPT FUNCTION
  // ===========================================================================
  function interruptAssistant() {
    if (!openaiReady || !assistantSpeaking) return;
    console.log("[INTERRUPT] Manual");
    assistantSpeaking = false;
    openai.send(JSON.stringify({ type: "response.cancel" }));
    ws.send(JSON.stringify({ type: "interrupt" }));
  }


  // ===========================================================================
  // UNITY → SERVER
  // ===========================================================================
  ws.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data.toString("utf8")); } catch { return; }

    // Personality config from Unity
    if (msg.type === "personality_config") {
      personalityConfig = {
        responseLength: msg.response_length || "short",
        boldness: msg.boldness ?? 60,
        mystery: msg.mystery ?? 70,
        warmth: msg.warmth ?? 55,
        curiosity: msg.curiosity ?? 85,
        custom: msg.custom || ""
      };
      console.log("[PERSONALITY]", JSON.stringify(personalityConfig));

      // Update OpenAI session with new personality
      if (openaiReady) {
        openai.send(JSON.stringify({
          type: "session.update",
          session: {
            instructions: buildPersonalityPrompt(personalityConfig)
          }
        }));
        console.log("[PERSONALITY] Session updated");
      }
      return;
    }

    // Audio chunk
    if ((msg.type === "pcm16" || msg.type === "input_audio_buffer.append") && msg.audio) {
      // Interrupt if speaking
      if (assistantSpeaking) {
        interruptAssistant();
      }

      // Send to OpenAI
      if (openaiReady) {
        openai.send(JSON.stringify({
          type: "input_audio_buffer.append",
          audio: msg.audio,
        }));
      }

      // Send to Hume for emotion
      if (humeExpressionReady) {
        try {
          humeExpression.send(JSON.stringify({
            data: msg.audio,
            models: { prosody: {} },
            raw_text: false,
          }));
        } catch {}
      }

      return;
    }

    // Commit audio
    if (msg.type === "commit") {
      console.log("[COMMIT] Emotion:", currentEmotion);

      if (openaiReady) {
        if (currentEmotion !== "NEUTRAL") {
          openai.send(JSON.stringify({
            type: "conversation.item.create",
            item: {
              type: "message",
              role: "system",
              content: [{ type: "input_text", text: `[User emotion: ${currentEmotion}]` }]
            }
          }));
        }

        openai.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
        openai.send(JSON.stringify({ type: "response.create" }));
      }
    }

    // Manual interrupt from Unity
    if (msg.type === "interrupt") {
      interruptAssistant();
    }
  });


  // ===========================================================================
  // CLEANUP
  // ===========================================================================
  ws.on("close", () => {
    console.log("[UNITY] Disconnected");
    try { openai.close(); } catch {}
    try { humeExpression.close(); } catch {}
  });
});


// ---------------------------------------------------------------------------
// START SERVER
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 8080;

if (!process.env.OPENAI_API_KEY) console.error("[ERROR] OPENAI_API_KEY not set!");
if (!process.env.HUME_API_KEY) console.error("[ERROR] HUME_API_KEY not set!");

server.listen(PORT, () => {
  console.log("[SERVER] Listening on", PORT);
  console.log("[SERVER] RAG:", RAG_ENABLED ? "enabled" : "disabled");
  console.log("[SERVER] WEB:", WEB_SEARCH_ENABLED ? "enabled" : "disabled");
});