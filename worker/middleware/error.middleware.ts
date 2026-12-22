import {
  ERROR_CODE_I18N,
  resolveRequestLocale,
  translateApiErrorMessage,
} from '@shared/constants/error-codes';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ZodError } from 'zod';
import { type AppBindings, isDevOrTestEnv } from '../env';
import { AppError } from '../infra/errors';
import { logger } from '../infra/logger';

export function handleGlobalError(err: Error, c: Context<AppBindings>) {
  const requestId = c.get('requestId') || crypto.randomUUID();
  const local = isDevOrTestEnv(c.env);
  const locale = resolveRequestLocale(c.req.raw.headers);

  const langHeaders: Record<string, string> = locale !== 'zh-CN' ? { 'Content-Language': locale } : {};

  if (err instanceof ZodError) {
    const firstMsg = err.issues[0]?.message || '请求参数校验失败';
    const localizedMsg = translateApiErrorMessage(firstMsg, 'VALIDATION_ERROR', locale, 400);
    return c.json(
      {
        ok: false,
        error: localizedMsg,
        ...(locale !== 'zh-CN' && localizedMsg !== firstMsg ? { error_zh: firstMsg } : {}),
        code: 'VALIDATION_ERROR',
        details: err.issues,
        request_id: requestId,
      },
      400,
      langHeaders
    );
  }

  if (err instanceof AppError) {
    if (err.status >= 500) {
      logger.error('app_error', {
        request_id: requestId,
        code: err.code,
        path: c.req.path,
      });
    }
    const visible = err.expose || local;
    const rawMsg = visible ? err.message : ERROR_CODE_I18N[err.code][locale];
    const localizedMsg = translateApiErrorMessage(rawMsg, err.code, locale, err.status);
    return c.json(
      {
        ok: false,
        error: localizedMsg,
        ...(locale !== 'zh-CN' && visible && localizedMsg !== err.message ? { error_zh: err.message } : {}),
        code: err.code,
        ...(visible && err.details !== undefined ? { details: err.details } : {}),
        request_id: requestId,
      },
      err.status as ContentfulStatusCode,
      langHeaders
    );
  }

  logger.error('unhandled_error', {
    request_id: requestId,
    path: c.req.path,
    method: c.req.method,
    name: err.name,
  });

  const fallbackMsg = local
    ? translateApiErrorMessage(err.message || 'Internal Server Error', 'INTERNAL_ERROR', locale, 500)
    : ERROR_CODE_I18N.INTERNAL_ERROR[locale];

  return c.json(
    {
      ok: false,
      error: fallbackMsg,
      code: 'INTERNAL_ERROR',
      request_id: requestId,
    },
    500,
    langHeaders
  );
}
