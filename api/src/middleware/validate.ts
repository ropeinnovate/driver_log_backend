import type { ZodTypeAny, z } from 'zod';
import type { Request } from 'express';

export const parseBody = <S extends ZodTypeAny>(schema: S, req: Request): z.infer<S> => schema.parse(req.body ?? {});
export const parseQuery = <S extends ZodTypeAny>(schema: S, req: Request): z.infer<S> => schema.parse(req.query ?? {});
