import { useEffect, useState } from "react";
import { ENTITY_TABLES, entityOf, type Entity } from "../lib/entities";
import { useTablesVersion } from "../lib/live";
import { go } from "../lib/navigation";

// Spec: CHAT-7, CHAT-9
/** An id in an assistant message or scope bar, shown as its live title; opens what it names. */
export function EntityChip(props: { id: string; fallbackTitle?: string; fallbackPath?: string }) {
  const { id, fallbackTitle, fallbackPath } = props;
  const version = useTablesVersion(ENTITY_TABLES);
  const [entity, setEntity] = useState<Entity | null | undefined>(undefined);

  useEffect(() => {
    let live = true;
    void entityOf(id).then((e) => {
      if (live) setEntity(e);
    });
    return () => {
      live = false;
    };
  }, [id, version]);

  if (entity === undefined) {
    if (fallbackTitle) {
      return fallbackPath ? (
        <a
          href={fallbackPath}
          className="entity-chip"
          onClick={(e) => {
            e.preventDefault();
            go(fallbackPath);
          }}
        >
          {fallbackTitle}
        </a>
      ) : (
        <span className="entity-chip">{fallbackTitle}</span>
      );
    }
    return <span className="entity-chip pending">…</span>;
  }

  if (entity === null) {
    if (fallbackTitle) {
      return fallbackPath ? (
        <a
          href={fallbackPath}
          className="entity-chip"
          onClick={(e) => {
            e.preventDefault();
            go(fallbackPath);
          }}
        >
          {fallbackTitle}
        </a>
      ) : (
        <span className="entity-chip">{fallbackTitle}</span>
      );
    }
    return (
      <code className="entity-chip missing" title="Not in the book or library (any more)">
        {id}
      </code>
    );
  }

  return (
    <a
      href={entity.path}
      className={`entity-chip kind-${entity.kind.replace(" ", "-")}`}
      title={`${entity.kind}: ${entity.title}`}
      onClick={(e) => {
        e.preventDefault();
        go(entity.path);
      }}
    >
      {entity.title}
    </a>
  );
}
