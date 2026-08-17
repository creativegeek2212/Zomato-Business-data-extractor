(() => {
  'use strict';

  const encoder = new TextEncoder();
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xEDB88320 ^ (value >>> 1) : value >>> 1;
    crcTable[n] = value >>> 0;
  }

  async function crc32(blob) {
    let crc = 0xFFFFFFFF;
    const reader = blob.stream().getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const byte of value) crc = crcTable[(crc ^ byte) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  const dosStamp = date => {
    const year = Math.max(1980, date.getFullYear());
    return {
      time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
      date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    };
  };

  const header = (size, writer) => {
    const bytes = new Uint8Array(size);
    writer(new DataView(bytes.buffer));
    return bytes;
  };

  function safeEntryName(value) {
    const name = String(value || '').replace(/\\/g, '/');
    if (!name || name.includes('\u0000') || /^(?:\/|[A-Za-z]:)/.test(name)
      || name.split('/').some(part => part === '..' || part === '.')) {
      throw Error('An export filename contains an unsafe path.');
    }
    return name;
  }

  async function createZipBlob(files) {
    if (!Array.isArray(files) || files.length > 0xFFFF) throw Error('This export contains too many files for a standard ZIP archive.');
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    let centralSize = 0;
    for (const file of files) {
      const nameBytes = encoder.encode(safeEntryName(file.name));
      const blob = file.blob instanceof Blob ? file.blob : new Blob([file.blob]);
      if (nameBytes.length > 0xFFFF) throw Error('An export filename is too long for a standard ZIP archive.');
      if (blob.size > 0xFFFFFFFF) throw Error(`The file ${file.name} is too large for a standard ZIP archive.`);
      if (offset + 30 + nameBytes.length + blob.size > 0xFFFFFFFF) throw Error('The export is too large for a standard ZIP archive.');
      const checksum = await crc32(blob);
      const stamp = dosStamp(file.modifiedAt instanceof Date ? file.modifiedAt : new Date());
      const local = header(30 + nameBytes.length, view => {
        view.setUint32(0, 0x04034b50, true);
        view.setUint16(4, 20, true);
        view.setUint16(6, 0x0800, true);
        view.setUint16(8, 0, true);
        view.setUint16(10, stamp.time, true);
        view.setUint16(12, stamp.date, true);
        view.setUint32(14, checksum, true);
        view.setUint32(18, blob.size, true);
        view.setUint32(22, blob.size, true);
        view.setUint16(26, nameBytes.length, true);
        view.setUint16(28, 0, true);
        new Uint8Array(view.buffer, 30).set(nameBytes);
      });
      const central = header(46 + nameBytes.length, view => {
        view.setUint32(0, 0x02014b50, true);
        view.setUint16(4, 20, true);
        view.setUint16(6, 20, true);
        view.setUint16(8, 0x0800, true);
        view.setUint16(10, 0, true);
        view.setUint16(12, stamp.time, true);
        view.setUint16(14, stamp.date, true);
        view.setUint32(16, checksum, true);
        view.setUint32(20, blob.size, true);
        view.setUint32(24, blob.size, true);
        view.setUint16(28, nameBytes.length, true);
        view.setUint16(30, 0, true);
        view.setUint16(32, 0, true);
        view.setUint16(34, 0, true);
        view.setUint16(36, 0, true);
        view.setUint32(38, 0, true);
        view.setUint32(42, offset, true);
        new Uint8Array(view.buffer, 46).set(nameBytes);
      });
      localParts.push(local, blob);
      centralParts.push(central);
      offset += local.length + blob.size;
      centralSize += central.length;
      if (centralSize > 0xFFFFFFFF) throw Error('The export ZIP directory is too large.');
    }
    const end = header(22, view => {
      view.setUint32(0, 0x06054b50, true);
      view.setUint16(4, 0, true);
      view.setUint16(6, 0, true);
      view.setUint16(8, files.length, true);
      view.setUint16(10, files.length, true);
      view.setUint32(12, centralSize, true);
      view.setUint32(16, offset, true);
      view.setUint16(20, 0, true);
    });
    return new Blob([...localParts, ...centralParts, end], { type: 'application/zip' });
  }

  Object.defineProperty(globalThis, '__PDEZip', {
    value: Object.freeze({ createZipBlob }),
    configurable: false,
    writable: false,
  });
})();
