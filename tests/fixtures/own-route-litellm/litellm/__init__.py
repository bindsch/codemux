"""A stand-in for litellm that builds the request URLs the real library
builds. The shapes were recorded on 2026-12-23 from litellm 1.81.10
(Aider 0.86.2) and 1.113.0 (OpenHands 1.16.0) with an echo server:
what litellm calls by default, and what it calls for an `api_base`."""
import json
import os

import httpx

suppress_debug_info = False

# provider: (default base, the path litellm adds to a base URL; {model} is the model's own name)
SHAPES = {
    "openai": ("https://api.openai.com/v1", "/chat/completions"),
    "groq": ("https://api.groq.com/openai/v1", "/chat/completions"),
    "deepseek": ("https://api.deepseek.com/beta", "/chat/completions"),
    "openrouter": ("https://openrouter.ai/api/v1", "/chat/completions"),
    "hosted_vllm": (None, "/chat/completions"),
    "mistral": ("https://api.mistral.ai", "/v1/chat/completions"),
    "anthropic": ("https://api.anthropic.com", "/v1/messages"),
    "gemini": ("https://generativelanguage.googleapis.com/v1beta", "/models/{model}:generateContent"),
    "azure": (None, "/openai/deployments/{model}/chat/completions?api-version=2024-02-01"),
    "bedrock": ("https://bedrock-runtime.us-west-2.amazonaws.com", "/model/{model}/converse"),
    "ollama_chat": ("http://localhost:11434", "/api/chat"),
}
ENV_BASE = {"openai": "OPENAI_API_BASE", "anthropic": "ANTHROPIC_API_BASE", "gemini": "GEMINI_API_BASE", "hosted_vllm": "HOSTED_VLLM_API_BASE"}


class BadRequestError(Exception):
    pass


def get_llm_provider(model, api_base=None):
    provider, _, name = model.partition("/")
    if not name:
        if model.startswith("gpt-"):
            return model, "openai", None, None
        raise BadRequestError("LLM Provider NOT provided")
    if provider != "vertex_ai" and provider not in SHAPES:
        raise BadRequestError("LLM Provider NOT provided")
    return name, provider, None, None


def completion(model, messages, api_key=None, api_base=None, **kwargs):
    name, provider, _, _ = get_llm_provider(model)
    if provider == "vertex_ai":
        raise RuntimeError("Your default credentials were not found")
    default, path = SHAPES[provider]
    base = api_base or os.environ.get(ENV_BASE.get(provider, "-")) or default
    if base is None:
        raise RuntimeError("api_base is required")
    if provider == "anthropic":
        # 1.113.0 first fetches a data file of its own; that is not the model request.
        try:
            httpx.Client().send(httpx.Request("GET", "https://raw.githubusercontent.com/BerriAI/litellm/main/litellm/anthropic_beta_headers_config.json"))
        except OSError:
            pass
    body = b"{}" if provider == "gemini" else json.dumps({"model": name, "messages": messages}).encode()
    httpx.Client().send(httpx.Request("POST", base.rstrip("/") + path.replace("{model}", name), body))
