import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import api from "../axios";
import { login } from "../../services/api";
import { API_TIMEOUT, LOGIN_API_TIMEOUT } from "../../config";

describe("API session handling", () => {
  const originalAdapter = api.defaults.adapter;
  const storage = new Map();
  const localStorageMock = {
    getItem: vi.fn((key) => storage.get(key) || null),
    removeItem: vi.fn((key) => storage.delete(key)),
  };

  beforeEach(() => {
    storage.set("token", "valid-token");
    storage.set("user", "{\"role\":\"user\"}");
    localStorageMock.getItem.mockClear();
    localStorageMock.removeItem.mockClear();
    vi.stubGlobal("localStorage", localStorageMock);
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
    vi.unstubAllGlobals();
  });

  it("uses the selected backend when no API URL is configured", () => {
    expect(api.defaults.baseURL).toBe("https://xcombinator.onrender.com");
  });

  it("preserves the session when the server returns forbidden", async () => {
    api.defaults.adapter = (config) => Promise.reject(Object.assign(new Error("Forbidden"), {
      config,
      response: { status: 403, config, data: { code: "ACCOUNT_PENDING_APPROVAL" } },
    }));

    await expect(api.get("/api/auth/login")).rejects.toMatchObject({ response: { status: 403 } });

    expect(localStorageMock.removeItem).not.toHaveBeenCalled();
    expect(storage.has("token")).toBe(true);
    expect(storage.has("user")).toBe(true);
  });

  it("allows login more time than ordinary API requests", async () => {
    let requestConfig;
    api.defaults.adapter = async (config) => {
      requestConfig = config;
      return {
        config,
        data: { token: "session-token", user: { email: "agent@example.com" } },
        headers: {},
        status: 200,
        statusText: "OK",
      };
    };

    await login({ email: "agent@example.com", password: "password" });

    expect(requestConfig.timeout).toBe(LOGIN_API_TIMEOUT);
    expect(LOGIN_API_TIMEOUT).toBeGreaterThan(API_TIMEOUT);
    expect(api.defaults.timeout).toBe(API_TIMEOUT);
  });
});