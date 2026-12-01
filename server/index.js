import express from 'express';
import { existsSync } from 'node:fs';
import path from 'node:path';
import app from './app.js';

if (existsSync('dist')) {
  app.use(express.static('dist'));
  app.get(/.*/, (_req, res) => res.sendFile(path.resolve('dist/index.html')));
}

const port = Number(process.env.PORT || 3000);
app.listen(port, '127.0.0.1', () => {
  console.log(`TechMart API ready on http://localhost:${port}`);
});
