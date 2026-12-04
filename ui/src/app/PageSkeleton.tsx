import { Page, Skeleton, SkeletonStack } from "@atliq/ui";

/** The shape of a standard page while its code or data loads (no layout shift when content arrives). */
export function PageSkeleton() {
  return (
    <Page>
      <SkeletonStack label="Loading page" className="cx-page-skeleton">
        <Skeleton variant="text" width={140} />
        <Skeleton variant="title" width="min(420px, 70%)" />
        <Skeleton variant="text" width="min(520px, 90%)" />
        <div className="cx-page-skeleton__rows">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} variant="row" />
          ))}
        </div>
      </SkeletonStack>
    </Page>
  );
}
