import { createClient } from 'npm:@supabase/supabase-js@2.57.4';
import { createStorageClient } from './_qoder/storage.mjs';
import { handlerFromEnvironment } from './native-app.mjs';

Deno.serve(
  handlerFromEnvironment((name: string) => Deno.env.get(name), createClient, createStorageClient),
);
