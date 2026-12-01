import env from '../../../../config/env';
import { BadRequestError, UnauthorizedError } from '../../../../lib/errors';
import { IOAuthProviderHandler, OAuthTokenResult } from '../oauth-provider.interface';

export class SlackOAuthProvider implements IOAuthProviderHandler {
  readonly providerKey = 'slack';

  isConfigured(): boolean {
    return Boolean(env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET);
  }

  buildAuthorizationUrl(params: {
    state: string;
    redirectUri: string;
    scopes: string[];
    codeChallenge?: string;
  }): string {
    if (!this.isConfigured()) {
      const err = new BadRequestError(
        'Slack OAuth is not configured. Please set SLACK_CLIENT_ID and SLACK_CLIENT_SECRET in .env.'
      );
      (err as any).code = 'OAUTH_NOT_CONFIGURED';
      throw err;
    }

    const query = new URLSearchParams({
      client_id: env.SLACK_CLIENT_ID,
      redirect_uri: params.redirectUri,
      user_scope: params.scopes.join(','),
      state: params.state,
    });

    if (params.codeChallenge) {
      query.set('code_challenge', params.codeChallenge);
      query.set('code_challenge_method', 'S256');
    }

    return `https://slack.com/oauth/v2/authorize?${query.toString()}`;
  }

  async exchangeCode(params: {
    code: string;
    redirectUri: string;
    codeVerifier?: string | null;
  }): Promise<OAuthTokenResult> {
    if (
      process.env.NODE_ENV === 'test' &&
      (!env.SLACK_CLIENT_SECRET || env.SLACK_CLIENT_SECRET.includes('mock'))
    ) {
      return {
        accessToken: `xoxp-mock-slack-access-${params.code}`,
        refreshToken: `xoxe-mock-slack-refresh-${params.code}`,
        expiresIn: 43200,
        tokenType: 'Bearer',
        extraData: {
          slackTeamId: 'T_MOCK_TEAM',
          slackTeamName: 'Mock Slack Workspace',
          slackUserId: 'U_MOCK_USER',
        },
      };
    }

    const bodyParams = new URLSearchParams({
      client_id: env.SLACK_CLIENT_ID,
      client_secret: env.SLACK_CLIENT_SECRET,
      code: params.code,
      redirect_uri: params.redirectUri,
    });

    if (params.codeVerifier) {
      bodyParams.set('code_verifier', params.codeVerifier);
    }

    const res = await fetch('https://slack.com/api/oauth.v2.access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: bodyParams.toString(),
    });

    const json = (await res.json()) as any;
    if (!json.ok) {
      throw new BadRequestError(`Slack OAuth exchange failed: ${json.error || 'unknown_error'}`);
    }

    const authedUser = json.authed_user || {};
    const accessToken = authedUser.access_token || json.access_token;
    if (!accessToken) {
      throw new BadRequestError('Slack OAuth exchange did not return a user access token');
    }

    const rawScope = authedUser.scope || json.scope || '';
    const scopes = rawScope
      ? String(rawScope)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    const expiresIn =
      typeof authedUser.expires_in === 'number'
        ? authedUser.expires_in
        : typeof json.expires_in === 'number'
          ? json.expires_in
          : undefined;

    return {
      accessToken,
      refreshToken: authedUser.refresh_token || json.refresh_token,
      expiresIn,
      tokenType: 'Bearer',
      scopes,
      extraData: {
        slackTeamId: json.team?.id,
        slackTeamName: json.team?.name,
        slackUserId: authedUser.id,
      },
    };
  }

  async refreshToken(refreshToken: string): Promise<OAuthTokenResult> {
    if (
      process.env.NODE_ENV === 'test' &&
      (!env.SLACK_CLIENT_SECRET || env.SLACK_CLIENT_SECRET.includes('mock'))
    ) {
      return {
        accessToken: `xoxp-mock-refreshed-${Date.now()}`,
        refreshToken: `xoxe-mock-refreshed-${Date.now()}`,
        expiresIn: 43200,
        tokenType: 'Bearer',
      };
    }

    if (!this.isConfigured()) {
      throw new UnauthorizedError('Slack OAuth client credentials are not configured for token refresh');
    }

    const bodyParams = new URLSearchParams({
      client_id: env.SLACK_CLIENT_ID,
      client_secret: env.SLACK_CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });

    const res = await fetch('https://slack.com/api/oauth.v2.access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: bodyParams.toString(),
    });

    const json = (await res.json()) as any;
    if (!json.ok) {
      throw new UnauthorizedError(`Slack token refresh failed: ${json.error || 'invalid_grant'}`);
    }

    const authedUser = json.authed_user || {};
    const accessToken = authedUser.access_token || json.access_token;
    if (!accessToken) {
      throw new UnauthorizedError('Slack token refresh did not return an access token');
    }

    const rawScope = authedUser.scope || json.scope || '';
    return {
      accessToken,
      refreshToken: authedUser.refresh_token || json.refresh_token || refreshToken,
      expiresIn: typeof authedUser.expires_in === 'number' ? authedUser.expires_in : json.expires_in,
      tokenType: 'Bearer',
      scopes: rawScope
        ? String(rawScope)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined,
    };
  }

  async revokeToken(accessToken: string): Promise<void> {
    if (!accessToken || (process.env.NODE_ENV === 'test' && accessToken.includes('mock'))) {
      return;
    }

    await fetch('https://slack.com/api/auth.revoke', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    }).catch(() => {});
  }
}

export const slackOAuthProvider = new SlackOAuthProvider();
