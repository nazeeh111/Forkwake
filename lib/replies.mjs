/** Follow one path or two paths from a validated cut. Only the owner sees snapshots. */
import {i32, SEQUENCE_LIMIT} from './values.mjs';

export async function walkReplies({root, snapshot, left, right, advance}) {
  const paths = right === undefined ? [left] : [left, right];
  for (const path of paths) {
    if (!Array.isArray(path) || !path.length || root.summary.decisionCount + path.length > SEQUENCE_LIMIT) {
      throw Error(`Each branch needs one or more replies, up to ${SEQUENCE_LIMIT} decisions including history`);
    }
    path.forEach(i32);
  }
  // Keep command arguments stable if a library caller edits a draft mid-run.
  left = [...left];
  if (right !== undefined) right = [...right];
  const nodes = [root];
  async function follow(point, path, start, end) {
    for (let i = start; i < end; i++) {
      if (!point.snapshot) throw Error('Unused responses remain after the guest completed');
      point = await advance(point.snapshot, {
        nodeId: 'n' + nodes.length, parentId: point.node.nodeId, response: path[i],
        additionalResponses: path.slice(0, i + 1)
      });
      nodes.push(point.node);
    }
    return point;
  }

  const initial = {node: root, snapshot};
  if (right === undefined) return {nodes, left: await follow(initial, left, 0, left.length)};

  let common = 0;
  while (common < Math.min(left.length, right.length) && left[common] === right[common]) common++;
  const shared = await follow(initial, left, 0, common);
  // The owner's worker receives a structured clone of this cut on each edge.
  // Run suffixes sequentially so one comparison has only one live worker.
  const a = await follow(shared, left, common, left.length);
  const b = await follow(shared, right, common, right.length);
  return {nodes, shared: shared.node, left: a, right: b};
}

function branch(node) {
  return {
    nodeId: node.nodeId,
    replies: node.additionalResponses,
    status: node.status,
    returnI32: node.status === 'completed' ? node.summary.returnI32 : null,
    workspace: node.status === 'captured' ? node.nodeId + '.forkwake' : null
  };
}

/** Render facts from the executed nodes, separately from their private handles. */
export function comparison({nodes, shared, left: a, right: b}) {
  const left = branch(a.node), right = branch(b.node);
  const common = shared.additionalResponses.length;
  const relation = common < Math.min(left.replies.length, right.replies.length) ? 'diverged'
    : left.replies.length === right.replies.length ? 'identical-replies'
    : left.replies.length < right.replies.length ? 'left-prefix' : 'right-prefix';
  const finished = left.status === 'completed' && right.status === 'completed';
  const scripts = a.node.report?.kind === 'javascript' && b.node.report?.kind === 'javascript';
  return {
    relation, sharedNodeId: shared.nodeId,
    requestedAdvances: left.replies.length + right.replies.length,
    executedAdvances: nodes.length - 1,
    sharedAdvances: common,
    firstDifferentReply: relation === 'diverged' ? {
      ordinal: shared.summary.decisionCount + 1,
      label: shared.report?.pendingLabel ?? null,
      pending: shared.summary.pending,
      left: left.replies[common], right: right.replies[common]
    } : null,
    left, right,
    sameReturnI32: finished ? left.returnI32 === right.returnI32 : null,
    sameEmittedText: finished && scripts ? a.node.report.output === b.node.report.output : null
  };
}
