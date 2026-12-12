import { randomBytes } from 'node:crypto';
import type { Library, ServerUser, ServiceUser, UserPolicy } from './domain.ts';
import { UnknownLibrary } from './mediaserver.ts';
import type { SetupClient } from './mediaserver.ts';

export const SERVICE_USER_NAME = 'mediapeer';

export function servicePolicy(folderAccessIds: string[]): UserPolicy {
  return {
    hidden: true,
    admin: false,
    disabled: false,
    deletion: false,
    allFolders: false,
    folderAccessIds,
    playback: true,
    liveTv: false,
    downloading: false,
    preferenceEditing: false,
    remoteAccess: true,
  };
}

// A user already on the server under the service user's name, as the person sees it before MediaPeer may take it over.
export type FoundUser = { id: string; name: string; hidden: boolean; disabled: boolean; lastUsed?: string };

// What setup did about the service user. confirm-adopt: a user by that name is there, and nothing on the server
// changed; setup takes it over only once its id comes back approved. admin: an administrator has the name, and
// MediaPeer never takes one over, since its policy would demote it.
export type Takeover = { state: 'linked'; serviceUser: ServiceUser } | { state: 'confirm-adopt'; user: FoundUser } | { state: 'admin'; user: FoundUser };

// approved: the ids MediaPeer may take over without asking: the one the person agreed to, and its own from an earlier setup.
export async function linkServiceUser(admin: SetupClient, sharedLibraryIds: string[], approved: string[] = []): Promise<Takeover> {
  const accessIds = await accessFor(admin, sharedLibraryIds);
  const found = await admin.findServiceUser();
  if (found?.policy.admin) return { state: 'admin', user: foundUser(found) };
  if (found && !approved.includes(found.id)) return { state: 'confirm-adopt', user: foundUser(found) };
  const user = found ?? (await admin.createServiceUser());
  await admin.setServicePolicy(user.id, servicePolicy(accessIds));
  const password = randomBytes(24).toString('base64url');
  await admin.setServicePassword(user.id, password);
  const { token, userId } = await admin.signInServiceUser(password);
  return { state: 'linked', serviceUser: { id: userId, name: user.name, password, token } };
}

const foundUser = ({ id, name, policy, lastUsed }: ServerUser): FoundUser => ({ id, name, hidden: policy.hidden, disabled: policy.disabled, ...(lastUsed && { lastUsed }) });

// What the friend sees changes; the service user's password and token stay.
export async function shareLibraries(admin: SetupClient, userId: string, sharedLibraryIds: string[]): Promise<void> {
  await admin.setServicePolicy(userId, servicePolicy(await accessFor(admin, sharedLibraryIds)));
}

// The service user sees the shared libraries, and every library with movies or episodes, so MediaPeer knows what you own.
async function accessFor(admin: SetupClient, sharedLibraryIds: string[]): Promise<string[]> {
  const libraries = await admin.libraries();
  const unknown = sharedLibraryIds.find((id) => !libraries.some((lib) => lib.id === id));
  if (unknown !== undefined) throw new UnknownLibrary(`No library with id ${unknown} on this server.`);
  const accessIds: string[] = [];
  for (const lib of libraries) {
    if (sharedLibraryIds.includes(lib.id) || (await holdsOwnedTitles(admin, lib))) accessIds.push(lib.accessId);
  }
  return accessIds;
}

async function holdsOwnedTitles(admin: SetupClient, lib: Library): Promise<boolean> {
  if (lib.collectionType === 'movies' || lib.collectionType === 'tvshows') return true;
  if (lib.collectionType !== undefined && lib.collectionType !== 'mixed') return false;
  return admin.holdsMoviesOrEpisodes(lib.id);
}
