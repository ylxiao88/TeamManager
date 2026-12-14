import {avatarOptions} from './avatar-options';

export const USER_AVATARS = avatarOptions.map(([id, name]) => ({ id, name, src: new URL(`../assets/user-avatars/${id}.webp`, import.meta.url).href }));

export const avatarById = (value: unknown) => USER_AVATARS.find(avatar => avatar.id === value);
export const avatarStorageKey = (viewerKey: string) => `teammanager:user-avatar:v1:${viewerKey}`;
