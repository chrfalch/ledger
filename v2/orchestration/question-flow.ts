import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Inspection, Operation, Scheduled } from '../execution/journal.js';
import type { Coordinator } from './coordinator.js';

export type QuestionInput = {
  questionId: string;
  operation: string;
  installation: string;
  prompt: string;
};
export type QuestionRecord = Readonly<QuestionInput & { digest: string }>;

export type AnswerInput = {
  questionId: string;
  answerId: string;
  value: string;
};
export type AnswerRecord = Readonly<AnswerInput & { operation: string; digest: string }>;

type QuestionRow = { question_id: string; operation: string; installation: string; prompt: string; digest: string };
type AnswerRow = { question_id: string; answer_id: string; operation: string; value: string; digest: string };

const schema = `
  CREATE TABLE IF NOT EXISTS questions (
    question_id TEXT PRIMARY KEY,
    operation TEXT NOT NULL,
    installation TEXT NOT NULL,
    prompt TEXT NOT NULL,
    digest TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS questions_by_operation ON questions(operation);
  CREATE TABLE IF NOT EXISTS answers (
    question_id TEXT PRIMARY KEY REFERENCES questions(question_id),
    answer_id TEXT UNIQUE NOT NULL,
    operation TEXT NOT NULL,
    value TEXT NOT NULL,
    digest TEXT NOT NULL
  ) STRICT;
`;

function label(value: string) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) {
    throw Error('Invalid question-flow field');
  }
  return value;
}

function digestOf(payload: object) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction !== false) db.exec('ROLLBACK');
    throw error;
  }
}

function toQuestion(row: QuestionRow): QuestionRecord {
  return Object.freeze({
    questionId: row.question_id,
    operation: row.operation,
    installation: row.installation,
    prompt: row.prompt,
    digest: row.digest,
  });
}

function toAnswer(row: AnswerRow): AnswerRecord {
  return Object.freeze({
    questionId: row.question_id,
    answerId: row.answer_id,
    operation: row.operation,
    value: row.value,
    digest: row.digest,
  });
}

// Synthetic, local-only helper pairing Coordinator with a separate SQLite
// question/answer store. Blocks completion while any question is unanswered.
export class QuestionFlow {
  constructor(private readonly db: DatabaseSync, private readonly coordinator: Coordinator) {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON');
    transaction(db, () => db.exec(schema));
  }

  submit(tree: readonly Scheduled[]) {
    return this.coordinator.submit(tree);
  }

  refresh() {
    return this.coordinator.refresh();
  }

  next(installation: string, check: (op: Operation) => Inspection) {
    return this.coordinator.next(installation, check);
  }

  private findQuestion(questionId: string) {
    const row = this.db.prepare(
      'SELECT question_id, operation, installation, prompt, digest FROM questions WHERE question_id = ?'
    ).get(questionId) as QuestionRow | undefined;
    return row && toQuestion(row);
  }

  ask(input: QuestionInput): QuestionRecord {
    const questionId = label(input.questionId);
    const operation = label(input.operation);
    const installation = label(input.installation);
    const prompt = label(input.prompt);
    const digest = digestOf({ questionId, operation, installation, prompt });

    const prior = this.findQuestion(questionId);
    if (prior) {
      if (prior.digest !== digest) throw Error('Conflicting question');
      return prior;
    }

    const op = this.coordinator.refresh().find(item => item.start.operation === operation);
    if (!op || op.start.installation !== installation || op.state !== 'uncertain') {
      throw Error('Question requires an active operation');
    }

    return transaction(this.db, () => {
      const current = this.findQuestion(questionId);
      if (current) {
        if (current.digest !== digest) throw Error('Conflicting question');
        return current;
      }
      this.db.prepare('INSERT INTO questions VALUES (?,?,?,?,?)')
        .run(questionId, operation, installation, prompt, digest);
      return Object.freeze({ questionId, operation, installation, prompt, digest });
    });
  }

  answer(input: AnswerInput): AnswerRecord {
    const questionId = label(input.questionId);
    const answerId = label(input.answerId);
    const value = label(input.value);

    return transaction(this.db, () => {
      const question = this.findQuestion(questionId);
      if (!question) throw Error('Unknown question');
      const digest = digestOf({ questionId, operation: question.operation, answerId, value });

      const byQuestion = this.db.prepare(
        'SELECT question_id, answer_id, operation, value, digest FROM answers WHERE question_id = ?'
      ).get(questionId) as AnswerRow | undefined;
      if (byQuestion) {
        if (byQuestion.answer_id === answerId && byQuestion.digest === digest) return toAnswer(byQuestion);
        if (byQuestion.answer_id === answerId) throw Error('Conflicting answer');
        throw Error('Question already answered');
      }

      const byAnswer = this.db.prepare(
        'SELECT question_id FROM answers WHERE answer_id = ?'
      ).get(answerId) as { question_id: string } | undefined;
      if (byAnswer) throw Error('Conflicting answer');

      this.db.prepare('INSERT INTO answers VALUES (?,?,?,?,?)')
        .run(questionId, answerId, question.operation, value, digest);
      return Object.freeze({ questionId, answerId, operation: question.operation, value, digest });
    });
  }

  pending(operation?: string): QuestionRecord[] {
    if (operation !== undefined) {
      const rows = this.db.prepare(`
        SELECT q.question_id, q.operation, q.installation, q.prompt, q.digest
        FROM questions q LEFT JOIN answers a ON a.question_id = q.question_id
        WHERE a.question_id IS NULL AND q.operation = ? ORDER BY q.rowid
      `).all(label(operation)) as QuestionRow[];
      return rows.map(toQuestion);
    }
    const rows = this.db.prepare(`
      SELECT q.question_id, q.operation, q.installation, q.prompt, q.digest
      FROM questions q LEFT JOIN answers a ON a.question_id = q.question_id
      WHERE a.question_id IS NULL ORDER BY q.rowid
    `).all() as QuestionRow[];
    return rows.map(toQuestion);
  }

  answers(operation?: string): AnswerRecord[] {
    if (operation !== undefined) {
      const rows = this.db.prepare(
        'SELECT question_id, answer_id, operation, value, digest FROM answers WHERE operation = ? ORDER BY rowid'
      ).all(label(operation)) as AnswerRow[];
      return rows.map(toAnswer);
    }
    const rows = this.db.prepare(
      'SELECT question_id, answer_id, operation, value, digest FROM answers ORDER BY rowid'
    ).all() as AnswerRow[];
    return rows.map(toAnswer);
  }

  resolve(operation: string, installation: string, outcome: 'unused' | 'finished', receipt: string) {
    const opId = label(operation);
    const inst = label(installation);
    const proof = label(receipt);
    if (outcome === 'finished' && this.pending(opId).length > 0) {
      throw Error('Question pending');
    }
    return this.coordinator.resolve(opId, inst, outcome, proof);
  }
}
