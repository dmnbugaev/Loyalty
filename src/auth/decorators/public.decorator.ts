import { SetMetadata } from "@nestjs/common";

export const PUBLIC_KEY = "isPublic";

/** Marks a route as reachable without a JWT (login, health). */
export const Public = () => SetMetadata(PUBLIC_KEY, true);
