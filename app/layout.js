import './globals.css';

export const metadata = {
  title: 'CSV → JSON Converter | Free Online Tool',
  description:
    'Convert CSV files to JSON instantly in your browser. Free, fast, and private — no server upload required. Supports custom delimiters, nested keys, and more.',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link
          href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&family=JetBrains+Mono:wght@400;500&display=swap"
          rel="stylesheet"
        />
      </head>
      <body>{children}</body>
    </html>
  );
}
