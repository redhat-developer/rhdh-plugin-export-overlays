import { KeycloakHelper } from "@red-hat-developer-hub/e2e-test-utils/keycloak";
import {
  RBAC_DESCRIPTIVE_USERS,
  RBAC_GROUPS,
} from "../constants/users-and-groups";

export async function createUsersAndGroups(): Promise<void> {
  const keycloak = new KeycloakHelper();

  await keycloak.deploy();

  const realm = process.env.KEYCLOAK_REALM ?? "";

  // The shared Keycloak occasionally drops the connection mid-setup
  // ("SocketError: other side closed"). Retry the whole delete-and-create
  // sequence so a transient drop does not abort the suite before RHDH is
  // deployed. Each attempt deletes the users first, so a retry recreates them
  // with their password and groups rather than skipping them as existing.
  const maxAttempts = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      // Check if users already exist due to a test failure/restart
      if (await keycloak.getUsers(realm)) {
        // Randomly generated passwords will be recreated everytime the tests are restarted
        // We need to clean up the old users so that the new passwords can take affect
        for (const user of Object.values(RBAC_DESCRIPTIVE_USERS)) {
          await keycloak.deleteUser(realm, user.username);
        }
      }

      await keycloak.configureForRHDH({
        realm: realm,
        groups: Object.values(RBAC_GROUPS).filter((g) => g.keycloak),
        users: Object.values(RBAC_DESCRIPTIVE_USERS),
      });
      return;
    } catch (error) {
      if (attempt >= maxAttempts) throw error;
      console.warn(
        `[Keycloak] user and group setup attempt ${attempt}/${maxAttempts} failed: ${(error as Error).message}; retrying in 5s`,
      );
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}
