"""Read a binary stream as CSV text while hashing every byte (constant memory)."""
import csv
import hashlib
import io


class HashingReader(io.RawIOBase):
    def __init__(self, raw):
        self._raw = raw
        self._sha = hashlib.sha256()

    def readable(self) -> bool:
        return True

    def readinto(self, buffer) -> int:
        data = self._raw.read(len(buffer))
        n = len(data)
        buffer[:n] = data
        self._sha.update(data)
        return n

    def hexdigest(self) -> str:
        return self._sha.hexdigest()


def open_csv(reader: HashingReader) -> csv.DictReader:
    text = io.TextIOWrapper(io.BufferedReader(reader, buffer_size=1 << 20),
                            encoding="utf-8-sig", newline="")
    return csv.DictReader(text)
