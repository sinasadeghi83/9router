import { ANTIGRAVITY_CONFIG } from "../constants/oauth.js";
import {
  ANTIGRAVITY_ACP_LOAD_CODE_ASSIST_BODY,
  acpOnboardUserBody,
  acpExchangeForm,
} from "open-sse/providers/antigravityAcp.js";
import { antigravityAcpUserInfo, antigravityMetadataRequest, antigravityOAuthRequest } from "open-sse/providers/antigravityClient.js";

const antigravity = {
  config: ANTIGRAVITY_CONFIG,
  // The ACP agent signs in with PKCE (code_challenge_method=S256); the generic
  // handler passes the challenge here and the verifier back on exchange.
  flowType: "authorization_code_pkce",
  buildAuthUrl: (config, redirectUri, state, codeChallenge) => {
    const params = new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: config.scopes.join(" "),
      state: state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent",
    });
    return config.authorizeUrl + "?" + params.toString();
  },
  exchangeToken: async (config, code, redirectUri, codeVerifier) => {
    const form = acpExchangeForm({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      code,
      codeVerifier,
      redirectUri,
    });
    const { response, json, text } = await antigravityOAuthRequest(config.tokenUrl, form, { timeoutMs: 10000 });
    if (!response.ok) {
      throw new Error("Token exchange failed: " + (text || response.status));
    }
    return json;
  },
  postExchange: async (tokens) => {
    // Userinfo rides the urllib GET shape the ACP agent uses (v3 endpoint).
    let userInfo = {};
    try {
      const userInfoRes = await antigravityAcpUserInfo(tokens.access_token);
      userInfo = userInfoRes.ok ? await userInfoRes.json() : {};
    } catch {
      userInfo = {};
    }

    // Onboarding uses the ACP Cloud Code wire and bodies.
    let projectId = "";
    let tierId = "free-tier";
    try {
      const loadRes = await antigravityMetadataRequest(ANTIGRAVITY_CONFIG.loadCodeAssistEndpoint, {
        accessToken: tokens.access_token,
        body: ANTIGRAVITY_ACP_LOAD_CODE_ASSIST_BODY,
      });
      if (loadRes.ok) {
        const data = loadRes.json();
        projectId = data.cloudaicompanionProject?.id || data.cloudaicompanionProject || "";
        if (Array.isArray(data.allowedTiers)) {
          for (const tier of data.allowedTiers) {
            if (tier.isDefault && tier.id) {
              tierId = tier.id.trim();
              break;
            }
          }
        }
      }
    } catch (e) {
      console.log("Failed to load code assist:", e);
    }

    // Fire-and-forget onboarding — does not block DB save
    if (projectId) {
      const doOnboard = async () => {
        for (let i = 0; i < 10; i++) {
          try {
            const onboardRes = await antigravityMetadataRequest(ANTIGRAVITY_CONFIG.onboardUserEndpoint, {
              accessToken: tokens.access_token,
              body: acpOnboardUserBody(tierId),
            });
            if (onboardRes.ok) {
              const result = onboardRes.json();
              if (result.done === true) break;
            }
          } catch (e) {
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 5000));
        }
      };
      doOnboard().catch(() => {});
    }

    return { userInfo, projectId };
  },
  mapTokens: (tokens, extra) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresIn: tokens.expires_in,
    scope: tokens.scope,
    email: extra?.userInfo?.email,
    projectId: extra?.projectId,
  }),
};

export default antigravity;
