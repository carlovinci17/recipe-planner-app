import { getActiveHousehold } from "@/lib/services/active-household";
import { BackLink } from "@/components/ui/back-link";
import { Card, CardContent } from "@/components/ui/card";
import { AdminTools } from "./admin-tools";

export const metadata = { title: "Admin" };

export default async function AdminPage() {
  const household = await getActiveHousehold();

  return (
    <div className="container max-w-2xl space-y-6 py-6">
      <BackLink href="/settings" label="Settings" />
      <div>
        <h1 className="font-display text-2xl font-semibold">Admin</h1>
        <p className="text-sm text-muted-foreground">
          Bulk tools for {household.name}&apos;s recipe library. Each tool checks first and shows what
          it would change; nothing happens until you confirm.
        </p>
      </div>
      {household.role === "owner" ? (
        <AdminTools />
      ) : (
        <Card>
          <CardContent className="pt-6 text-sm text-muted-foreground">
            Only household owners can use admin tools.
          </CardContent>
        </Card>
      )}
    </div>
  );
}
