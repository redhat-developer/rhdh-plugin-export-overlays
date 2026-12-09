import { KeycloakHelper } from "@red-hat-developer-hub/e2e-test-utils/keycloak";
import {
  RBAC_DESCRIPTIVE_USERS,
  RBAC_GROUPS,
} from "../constants/users-and-groups";

export async function createUsersAndGroups(): Promise<void> {
  const keycloak = new KeycloakHelper();

  await keycloak.deploy();

  // Passwords are stable, and configureForRHDH leaves existing users in place.
  // Deleting them on a worker restart races the Keycloak catalog provider and
  // evicts the user entities mid-run.
  const realm = process.env.KEYCLOAK_REALM ?? "";

  const config = {
    realm: realm,
    groups: Object.values(RBAC_GROUPS).filter((g) => g.keycloak),
    users: Object.values(RBAC_DESCRIPTIVE_USERS),
  };

  // The shared Keycloak occasionally drops the connection mid-setup
  // ("SocketError: other side closed"). configureForRHDH treats an existing
  // realm, client, group or user as a 409 conflict and skips it, so retrying
  // absorbs a drop that happens between entities instead of aborting the
  // whole suite before RHDH is deployed.
  //
  // Residual gap: KeycloakHelper.createUser sets the password and group
  // membership in the same try as users.create, and a 409 skips those steps.
  // If the drop lands after users.create succeeds but before resetPassword or
  // addToGroup finishes, the retry sees "user already exists" and reports
  // success, leaving that user without a password or without its groups
  // (e.g. current-user-owner missing rhdh-qe-2-team). This retry does not
  // repair such a partially created user.
  const maxAttempts = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      await keycloak.configureForRHDH(config);
      return;
    } catch (error) {
      if (attempt >= maxAttempts) throw error;
      console.warn(
        `[Keycloak] configureForRHDH attempt ${attempt}/${maxAttempts} failed: ${(error as Error).message}; retrying in 5s`,
      );
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}
